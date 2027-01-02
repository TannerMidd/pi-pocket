/**
 * `web.data`: 1 data API over the 2 storage tiers (beta 5 design §2.1; types and frozen contracts in `api/data.ts` and
 * `beta5-contracts.md`). `extension-web.ts` calls `webData` for each module version as it loads, and `app.ts` makes the
 * app's engine (`createDataService`) before the host.
 *
 * - **Tables.** `web.data.table(name)` declares the tables of the module's manifest (`data.tables`) while the module
 *   loads. The host picks each table's tier once, at the first declaration of its name (`dataTier`), and pins it for the
 *   table's life in `data-tiers.json`: stored data and the pin win over the rule, and a schema that needs the other tier
 *   is refused, never moved. Store tables go into the module's own store (`owned-store-web.ts`, its snapshots, quota and
 *   recovery); records tables are `web.records` collections, with their checks. A name that the module declares with
 *   `web.records` or `web.store` itself (beta 4) is served as it is: the same rows.
 * - **Load.** A table call rejects at once until the version is live; `onReady` runs after it went live.
 * - **Declared reads** (contract 1): `agentRead` for the agent entry's `ctx.data` (Track D) and `browserRead` for
 *   `pocket.data` (`http/data-routes.ts`). Only the tables and fields that the manifest declares; a table with no row
 *   grants and no knot rule only for the owner alone; a per-row rule otherwise; checked before the read and again before
 *   the answer.
 * - **Writes** (contract 2): `transaction` and `job`, journaled through the store's intents (`owned-store-intents.ts`)
 *   in the frozen order, or in 1 Durable commit.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ConversationRecords, ToolCallRef } from "../../types/pocket.d.ts";
import {
    type DataCaller,
    type DataPage,
    type DataQuery,
    type DataReadRule,
    type DataResult,
    type DataReadSpec,
    type DataRow,
    type DataTable,
    type DataTableSchema,
    type DataTier,
    type DataWatchEvent,
    DATA_READ_CHECKS,
    dataTier,
    type WebData,
} from "./api/data.ts";
import type { ModuleManifest } from "./api/manifest.ts";
import type { DurableIntentOp, OwnedStoreTx, OwnedTable } from "./api/owned-store.ts";
import type { PocketApp } from "./app.ts";
import { callAudience, type CallAudience } from "./app/record-tool.ts";
import type { User } from "./config.ts";
import { describe, FeatureUnavailable, HttpError } from "./errors.ts";
import { ExtensionRequest } from "./extension-request.ts";
import type { DepthWebPart, ExtensionWebs, WebPart } from "./extension-web.ts";
import type { ExtensionWeb, WebRequest } from "./host.ts";
import { declaredReads, readManifest, type ManifestSource } from "./module-manifest.ts";
import { STORE_PART_KEY } from "./npm-store-review.ts";
import { checkStoreSpec, storeAccess, tableOf, type StoreAccess } from "./owned-store.ts";
import type { CheckedStoreSpec } from "./owned-store-registry.ts";
import {
    jobKeyDoc,
    ledgerEntry,
    recordLedgerOp,
    storeOpLedgerDoc,
    useJobKey,
} from "./owned-store-docs.ts";
import { type DurableIntentExecutor, type JournalOutcome, opOf } from "./owned-store-intents.ts";
import { knotIntentExecutor } from "./knot-intents.ts";
import { recordApplyChangesExecutor, recordHistory } from "./record-stores.ts";
import {
    orderOf,
    pageLimit,
    storedTables,
    storeKey,
    storeQuery,
    storeStep,
    storeTable,
    tableKey,
} from "./owned-store-data.ts";
import { storesFolder } from "./owned-store-paths.ts";
import type { OwnedStores, StoreBinding } from "./owned-store-web.ts";
import {
    flatRow,
    putChange,
    readRecordHistories,
    recordId,
    recordOptions,
    recordPage,
} from "./record-data.ts";
import type { ManagedAccess, RecordBinding } from "./record-stores.ts";
import { declaration } from "./record-schema.ts";
import type { Staged } from "./staged-dropins.ts";

const context = BACKGROUND_CONTEXT;

/** This track's key in `WebPart.depth`: the version's `VersionData`. */
export const DATA_PART_KEY = "data";
/** The pins of the tiers, in the data folder: `{ version: 1, modules: { <module>: { <table>: tier } } }`. */
export const TIER_PINS_FILE = "data-tiers.json";

const bad = (message: string) => new HttpError(400, message);
const refused = (message: string) => new HttpError(403, message);
const loading = () =>
    new HttpError(
        409,
        "The table opens when the module is live: use it from routes, tools, jobs and onReady.",
    );
const gone = () => new HttpError(409, "This version of the module was replaced or turned off.");

// ─── Manifests ────────────────────────────────────────────────────────────────

let manifestOf: (source: ManifestSource) => ModuleManifest | undefined = readManifest;

/**
 * Reads manifests with `read` instead of `readManifest` (`module-manifest.ts`, Track B1), until the returned function
 * puts it back. For tests of the data engine alone.
 */
export function useManifestReader(
    read: (source: ManifestSource) => ModuleManifest | undefined,
): () => void {
    const before = manifestOf;

    manifestOf = read;

    return () => {
        manifestOf = before;
    };
}

/** A declared read as `{ fields, knot?, tools? }`. */
export function readSpec(spec: DataReadSpec): {
    readonly fields: readonly string[];
    readonly knot?: { readonly field: string; readonly capability: string };
    readonly tools?: readonly string[];
} {
    return Array.isArray(spec)
        ? { fields: spec }
        : (spec as Exclude<DataReadSpec, readonly string[]>);
}

// ─── Tier pins ────────────────────────────────────────────────────────────────

type Pins = { version: 1; modules: Record<string, Record<string, DataTier>> };

function readPins(dataDir: string): Pins {
    try {
        const value = JSON.parse(readFileSync(join(dataDir, TIER_PINS_FILE), "utf8")) as Pins;

        if (value?.version === 1 && typeof value.modules === "object" && value.modules !== null) {
            return value;
        }
    } catch {
        // None yet.
    }

    return { version: 1, modules: {} };
}

/** Pins `tiers` of `module` (only names with no pin yet), atomically. */
function pinTiers(
    dataDir: string,
    module: string,
    tiers: Readonly<Record<string, DataTier>>,
): void {
    const pins = readPins(dataDir);
    const own = (pins.modules[module] ??= {});
    let changed = false;

    for (const [name, tier] of Object.entries(tiers)) {
        if (own[name] === undefined) {
            own[name] = tier;
            changed = true;
        }
    }

    if (!changed) {
        return;
    }

    const path = join(dataDir, TIER_PINS_FILE);

    writeFileSync(`${path}.tmp`, JSON.stringify(pins, null, 2), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
}

// ─── Tables of a version ──────────────────────────────────────────────────────

/** A table that a module version reads or writes through `web.data`. */
export interface TableState {
    readonly name: string;
    readonly tier: DataTier;
    /** The manifest's schema; none for a table that the module declared with `web.records` or `web.store` itself. */
    readonly schema: DataTableSchema | undefined;
    /** Row grants (records `share: "rows"`). */
    readonly grants: boolean;
    /** No row grants and no `ref` either way: a job and the intent journal can write it. */
    readonly plain: boolean;
    /** Store tier: the table's Chord definition. */
    readonly def?: OwnedTable;
    /** Records tier: the collection's binding, and the module's own handle (the checks of `web.records`). */
    readonly records?: { readonly binding: RecordBinding; readonly handle: ConversationRecords };
    /** Its tier is not proven yet: the host proves it at the first call (`DataEngine.prove`). */
    readonly unproven?: true;
    proof?: Promise<void>;
}

/** The checked tables of a manifest, before they are declared (`DataEngine.declare`, then `DataEngine.bind`). */
interface DeclarePlan {
    readonly tiers: Readonly<Record<string, DataTier>>;
    readonly unproven: ReadonlySet<string>;
    readonly defs: readonly (readonly [string, DataTableSchema, OwnedTable])[];
    readonly options: readonly (readonly [string, DataTableSchema, unknown])[];
    readonly retired: ReadonlySet<string>;
    readonly stored: ReadonlyMap<string, unknown>;
    readonly pins: Readonly<Record<string, DataTier>>;
    readonly targets: ReadonlySet<string>;
}

/** The names that the module's own `web.records` and `web.store` took while it loaded (beta 4 APIs), and which. */
function takenNames(version: VersionData): Map<string, "web.records" | "web.store"> {
    const taken = new Map<string, "web.records" | "web.store">();

    for (const binding of version.part.records ?? []) {
        if (binding.retired !== true && !version.tables.has(binding.reader.name)) {
            taken.set(binding.reader.name, "web.records");
        }
    }

    for (const def of version.store()?.spec.tables ?? []) {
        if (!version.tables.has(def.name)) {
            taken.set(def.name, "web.store");
        }
    }

    return taken;
}

/** What 1 module version has of `web.data`. */
export class VersionData {
    readonly seam: DepthWebPart;
    readonly tables = new Map<string, TableState>();
    readonly readies: (() => unknown)[] = [];
    /** Each handle of `web.data.table`, by the table's name: its state comes at the end of the load. */
    readonly handles = new WeakMap<object, string>();
    /** The names that the module asked `web.data.table` for. */
    readonly asked = new Set<string>();
    /** Set once the module's `web` is known (`bindDataWeb`). */
    web: ExtensionWeb | undefined;
    readied = false;
    /** The manifest's tables, checked at the first `web.data.table` (`DataEngine.declare`). */
    plan: DeclarePlan | undefined;
    /** Set once the plan is declared, at the end of the load (`DataEngine.bind`). */
    declared = false;
    /** The tiers to pin once this version is published, not before (`DataEngine.bind`). */
    pins: Readonly<Record<string, DataTier>> | undefined;
    #manifest: { value: ModuleManifest | undefined } | undefined;

    constructor(seam: DepthWebPart) {
        this.seam = seam;
    }

    get part(): WebPart {
        return this.seam.part;
    }

    get module(): string {
        return this.seam.module;
    }

    manifest(): ModuleManifest | undefined {
        if (this.#manifest === undefined) {
            const { module, directory, file, part } = this.seam;
            // A staged version's files, or the manifest that the check before its import read: never the disk later.
            const files = part.staged ?? part.checked;
            const staged = files === undefined ? undefined : ({ file, files } as unknown as Staged);

            this.#manifest = {
                value: manifestOf({ module, directory, file, ...(staged && { staged }) }),
            };
        }

        return this.#manifest.value;
    }

    /** Whether this version is the live one of its module. */
    live(): boolean {
        const { part, webs, file } = this.seam;

        return !part.disposed && webs.live(file) === part;
    }

    /** Throws at once unless this version is live: while it loads, or once it went. */
    requireLive(): void {
        if (this.part.disposed) {
            throw gone();
        }

        if (!this.live()) {
            throw loading();
        }
    }

    /** The store of this version, if it declared one (`web.store` or store-tier tables). */
    store(): StoreBinding | undefined {
        return this.part.depth.get(STORE_PART_KEY) as StoreBinding | undefined;
    }

    /**
     * A table by name: one that `web.data` declared, else one that this version declared with `web.records` or
     * `web.store` itself (beta 4): served as it is, with the same rows.
     */
    resolve(name: string): TableState | undefined {
        const declared = this.tables.get(name);

        if (declared !== undefined) {
            return declared;
        }

        const binding = this.part.records?.find((each) => each.reader.name === name);

        if (binding !== undefined) {
            const handle = this.seam.webs.recordHandle(this.module, name)?.handle;

            if (handle === undefined) {
                return undefined;
            }

            const grants = binding.reader.grants === true;
            const linked = linkedOf(binding);

            return {
                name,
                tier: "records",
                schema: undefined,
                grants,
                plain: !grants && !linked,
                records: { binding, handle },
            };
        }

        const def = this.store()?.spec.tables.find((each) => each.name === name);

        return def === undefined
            ? undefined
            : { name, tier: "store", schema: undefined, grants: false, plain: true, def };
    }
}

/** Whether a records collection has a `ref`, or is the target of one (it then needs a person's request to write). */
function linkedOf(binding: RecordBinding): boolean {
    const refs = (binding.reader.versions ?? []).some((step) =>
        Object.values(step.fields).some((field) => typeof field === "object" && "ref" in field),
    );

    return refs || (binding.targets?.length ?? 0) > 0;
}

// ─── The engine ───────────────────────────────────────────────────────────────

/** A read of the agent entry's `ctx.data` (Track D calls it from its `serverCall` step, contract 1). */
export interface AgentDataRead {
    readonly module: string;
    /** The running tool call of the agent entry. A section or a hook (no `callId`) is refused. */
    readonly request: ToolCallRef;
    /** The agent entry's tool that reads, by its name in the manifest (without `<module>__`). */
    readonly tool: string;
    /**
     * The agent entry's step check: throws once the step no longer runs. Called before the read and again before the
     * answer (`DATA_READ_CHECKS`).
     */
    readonly live?: (check: (typeof DATA_READ_CHECKS)[number]) => void | Promise<void>;
    readonly table: string;
    /** `get` by key, or 1 page of a `query`. */
    readonly op:
        | { readonly kind: "get"; readonly key: string | readonly unknown[] }
        | { readonly kind: "query"; readonly query?: DataQuery };
}

/** A read of `pocket.data` in 1 tab of `user` (`http/data-routes.ts`). */
export interface BrowserDataRead {
    readonly module: string;
    readonly user: User;
    readonly table: string;
    readonly op: AgentDataRead["op"];
}

/** The app's data engine (`app.data`): 1 for each app, made as it opens, closed after the modules' cleanups. */
export interface DataService {
    /** `ctx.data` of the agent entry: declared reads only (contract 1). */
    agentRead(read: AgentDataRead): Promise<DataRow | DataPage | undefined>;
    /** `pocket.data` of a tab: declared reads only (contract 1). */
    browserRead(read: BrowserDataRead): Promise<DataRow | DataPage | undefined>;
    /** Whether `user` may watch `table` of `module` in a tab (a `pocket.data.watch`): the same checks as a read. */
    browserWatchable(module: string, user: User, table: string): void;
    /** The live version of `module`, if it has one. */
    version(module: string): VersionData | undefined;
    /** Tells the watches of `module`'s `table` (and the records tier's own events) that it changed. */
    changed(module: string, table: string): void;
    /** Listens to changes of the tables of `module` (`""`: all of them). Returns how to stop. */
    onChanged(listener: (module: string, table: string) => void): () => void;
    /** A tab went (`record-watch.ts`): its watches go. */
    tabGone(tab: object): void;
    onTabGone(listener: (tab: object) => void): () => void;
    close(): Promise<void>;
}

class DataEngine implements DataService {
    readonly #app: PocketApp;
    readonly #versions = new Map<string, Set<VersionData>>();
    readonly #listeners = new Set<(module: string, table: string) => void>();
    readonly #unhook: () => void;
    /** Seals the page cursors of declared reads (`#seal`): for this process only. */
    readonly #cursorKey = randomBytes(32);
    #closed = false;

    constructor(app: PocketApp) {
        this.#app = app;
        this.#unhook = app.loaderHooks.register("data", {
            onLoadPublish: ({ part }) => this.#published(part.depth.get(DATA_PART_KEY)),
            onAfterStagePublish: (stage) =>
                this.#published(this.#app.webs.live(stage.file)?.depth.get(DATA_PART_KEY)),
            onModuleDispose: ({ module }) => this.#prune(module),
        });
    }

    get app(): PocketApp {
        return this.#app;
    }

    get webs(): ExtensionWebs {
        return this.#app.webs;
    }

    get stores(): OwnedStores | undefined {
        return this.#app.depth.ownedStores;
    }

    /** The `VersionData` of a version that loads: 1 for each `WebPart`. */
    track(seam: DepthWebPart): VersionData {
        const found = seam.part.depth.get(DATA_PART_KEY);

        if (found instanceof VersionData) {
            return found;
        }

        const version = new VersionData(seam);
        const all = this.#versions.get(seam.module) ?? new Set();

        all.add(version);
        this.#versions.set(seam.module, all);
        seam.part.depth.set(DATA_PART_KEY, version);

        return version;
    }

    version(module: string): VersionData | undefined {
        for (const version of this.#versions.get(module) ?? []) {
            if (version.live()) {
                return version;
            }
        }

        return undefined;
    }

    #prune(module: string): void {
        const all = this.#versions.get(module);

        for (const version of all ?? []) {
            if (version.part.disposed) {
                all!.delete(version);
            }
        }
    }

    /** A version went live: its `onReady` functions run, after the other hooks of this step. */
    #published(found: unknown): void {
        if (!(found instanceof VersionData)) {
            return;
        }

        if (found.pins !== undefined) {
            pinTiers(this.#app.dataDir, found.module, found.pins);
            found.pins = undefined;
        }

        if (found.readied) {
            return;
        }

        found.readied = true;
        queueMicrotask(() => {
            for (const ready of found.readies.splice(0)) {
                this.runReady(found, ready);
            }
        });
    }

    runReady(version: VersionData, ready: () => unknown): void {
        if (version.part.disposed || this.#closed) {
            return;
        }

        try {
            void Promise.resolve(ready()).catch((error: unknown) =>
                this.#app.log(`${version.module}: web.data.onReady failed: ${describe(error)}`),
            );
        } catch (error) {
            this.#app.log(`${version.module}: web.data.onReady failed: ${describe(error)}`);
        }
    }

    /** The host's executor of an intent kind: the owned stores' own, else 1 made here (with owned stores off). */
    executor(kind: DurableIntentOp["kind"]): DurableIntentExecutor {
        const found = this.stores?.ops.get(kind);

        if (found !== undefined) {
            return found;
        }

        if (kind === "record.applyChanges") {
            return recordApplyChangesExecutor(this.webs.stores) as unknown as DurableIntentExecutor;
        }

        const knots = this.#app.depth.knots;

        if (knots !== undefined && (kind === "knot.upsertSummary" || kind === "knot.retire")) {
            return knotIntentExecutor(knots, kind);
        }

        throw new FeatureUnavailable("web.data", `${kind} cannot be applied here`);
    }

    // ─── Declaration ──────────────────────────────────────────────────────────

    /**
     * Plans every table of the manifest of `version`, once, at its first `web.data.table` while it loads: the checks of
     * the whole manifest (tiers, additive steps), with nothing declared yet. `bind` declares the plan at the end of the
     * load, once the module's code has said which names `web.records` and `web.store` take (design §6: in the
     * deprecation period a module may mix them with `data.tables`; each name has 1 tier and 1 API).
     */
    declare(version: VersionData): void {
        if (version.plan !== undefined) {
            return;
        }

        const manifest = version.manifest();
        const tables = manifest?.data?.tables ?? {};
        const module = version.module;

        // With no manifest, the module is on the beta 4 path: `web.data` is not there for it (design §2.3, §2.6).
        if (manifest === undefined) {
            throw new FeatureUnavailable(
                "web.data.table",
                `${module} has no manifest (pocket.json) that declares its tables`,
            );
        }

        if (Object.keys(tables).length === 0) {
            throw bad(
                `web.data: ${module} has no tables: declare them in its manifest (pocket.json, data.tables).`,
            );
        }

        const retired = new Set(manifest.data?.retired ?? []);

        // The pre-load pass: each stored name has its pin (also when the pins' file was lost), before any table.
        this.#pinStored();

        const pins = readPins(this.#app.dataDir).modules[module] ?? {};
        // An Undo's version checks its earlier schema against the snapshot that it puts back (`part.staged`).
        const stored = storedTables(this.#app.dataDir, module, version.part.staged);
        // The records histories as they are stored now (read-only, no module code); undefined: they cannot be read.
        const histories = readRecordHistories(this.#app.dataDir, module);
        const before = this.version(module);
        const history = (name: string) =>
            before?.part.records?.find((binding) => binding.reader.name === name)?.stored ??
            histories?.get(module)?.find((set) => set.name === name);
        const targets = new Set(
            Object.values(tables).flatMap((schema) =>
                Object.values(schema.fields).flatMap((field) =>
                    typeof field === "object" && field !== null && "ref" in field
                        ? [field.ref]
                        : [],
                ),
            ),
        );
        const tiers: Record<string, DataTier> = {};
        const unproven = new Set<string>();

        for (const [name, schema] of Object.entries(tables)) {
            if (retired.has(name)) {
                throw bad(`web.data: table ${name} is both declared and retired.`);
            }

            const onRecords = history(name) !== undefined;
            const onStore = stored.has(name);

            if ((onRecords && onStore) || (onRecords && pins[name] === "store")) {
                throw new HttpError(
                    409,
                    `web.data: table ${name} has stored data on both tiers; the host serves neither.`,
                );
            }

            const pinned = pins[name] ?? (onStore ? "store" : onRecords ? "records" : undefined);
            const rule = dataTier(schema, { targeted: targets.has(name) });
            const tier = dataTier(schema, {
                targeted: targets.has(name),
                ...(pinned !== undefined && { stored: pinned }),
            });

            if (tier === "store" && rule === "records") {
                throw new HttpError(
                    409,
                    `web.data: table ${name} is on the store tier for good (its tier pins at its first declaration); row grants, a conversation scope, row deltas and references need the records tier. A move is a migration that the module asks for; it is not in this Pi Pocket.`,
                );
            }

            // No pin and no proof that the name has no records rows: prove it at the first call, never serve it empty.
            if (pinned === undefined && tier === "store" && histories === undefined) {
                unproven.add(name);
            } else {
                tiers[name] = tier;
            }
        }

        const store = Object.entries(tables).filter(
            ([name]) => tiers[name] === "store" || unproven.has(name),
        );
        const records = Object.entries(tables).filter(([name]) => tiers[name] === "records");

        // Check all before any declaration: a refused manifest declares nothing. Only additive steps (design §2.1).
        const defs = store.map(([name, schema]) => {
            const kept = stored.get(name);

            return [
                name,
                schema,
                kept === undefined ? storeTable(name, schema) : storeStep(name, schema, kept),
            ] as const;
        });
        const options = records.map(
            ([name, schema]) => [name, schema, recordOptions(name, schema, history(name))] as const,
        );

        version.plan = { tiers, unproven, defs, options, retired, stored, pins, targets };
    }

    /**
     * The end of the load of `version` (`reload.ts`, `bindWebData`): declares the planned tables that the module's own
     * `web.records` and `web.store` did not take: the store-tier ones in 1 store (the module's `web.store` one, when it
     * has one), the records-tier ones as `web.records` collections. Pins the tier of each name that has none yet. A name
     * that the module asked `web.data.table` for and that a beta 4 API took too is refused: each name has 1 API.
     */
    bind(version: VersionData): void {
        const plan = version.plan;

        if (plan === undefined || version.declared) {
            return;
        }

        const manifest = version.manifest()!;
        const taken = takenNames(version);

        for (const name of version.asked) {
            const api = taken.get(name);

            if (api !== undefined) {
                throw bad(
                    `web.data: table ${name} is taken by ${api} too: a name has 1 API. Use web.data.table or ${api} for it, not both.`,
                );
            }
        }

        const { unproven, stored, pins, targets } = plan;
        const tiers = Object.fromEntries(
            Object.entries(plan.tiers).filter(([name]) => !taken.has(name)),
        );
        const defs = plan.defs.filter(([name]) => !taken.has(name));
        const options = plan.options.filter(([name]) => !taken.has(name));
        const retired = plan.retired;

        if (options.length > 0 && version.web === undefined) {
            throw new FeatureUnavailable(
                "web.data.table",
                "records-tier tables need owned stores on",
            );
        }

        if (defs.length > 0) {
            this.#declareStore(
                version,
                manifest,
                defs.map(([, , def]) => def),
            );
        }

        // Pinned once the version is published (`#published`): one that fails its manifest check pins nothing.
        version.pins = tiers;

        for (const [name, schema, def] of defs) {
            version.tables.set(name, {
                name,
                tier: "store",
                schema,
                grants: false,
                plain: true,
                def,
                ...(unproven.has(name) && { unproven: true }),
            });
        }

        // A retired records name keeps its stored history and rows, with no declaration (`preflight`).
        for (const name of retired) {
            if (pins[name] !== "store" && !stored.has(name) && !taken.has(name)) {
                const binding = declaration(name, {
                    versions: [{ version: 1, fields: { retired: "string" } }],
                    scope: "app",
                });

                (version.part.records ??= []).push({ ...binding, retired: true });
            }
        }

        for (const [name, schema, declared] of options) {
            const handle = version.web!.records(name, declared as never) as ConversationRecords;
            const binding = version.part.records!.at(-1)!;
            const grants = schema.share === "rows";
            const linked =
                targets.has(name) ||
                Object.values(schema.fields).some(
                    (field) => typeof field === "object" && field !== null && "ref" in field,
                );

            version.tables.set(name, {
                name,
                tier: "records",
                schema,
                grants,
                plain: !grants && !linked,
                records: { binding, handle },
            });
        }

        version.declared = true;
    }

    #pinned = false;

    /**
     * Once, before the first table: pins every stored name that has no pin yet, from the stored data alone (the records
     * histories, and the tables of each store). So a beta 4 records collection stays records, and a lost pins file comes
     * back as it was. A name stored on both tiers gets no pin (the host refuses it).
     */
    #pinStored(): void {
        if (this.#pinned) {
            return;
        }

        this.#pinned = true;

        const dataDir = this.#app.dataDir;
        const histories = readRecordHistories(dataDir);
        const modules = new Set<string>(histories?.keys() ?? []);
        let folders: string[] = [];

        try {
            folders = readdirSync(storesFolder(dataDir), { withFileTypes: true })
                .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
                .map((entry) => entry.name);
        } catch {
            // No stores.
        }

        folders.forEach((module) => modules.add(module));

        for (const module of modules) {
            const records = new Set((histories?.get(module) ?? []).map((set) => set.name));
            const store = new Set(storedTables(dataDir, module).keys());
            const tiers: Record<string, DataTier> = {};

            for (const name of records) {
                if (!store.has(name)) {
                    tiers[name] = "records";
                }
            }

            for (const name of store) {
                if (!records.has(name)) {
                    tiers[name] = "store";
                }
            }

            if (Object.keys(tiers).length > 0) {
                pinTiers(dataDir, module, tiers);
            }
        }
    }

    /**
     * The first call of a table whose tier the host could not prove at its declaration (the records histories could not
     * be read then): the host reads the module's records history through Durable. A name stored there is refused with
     * 409, and pinned to the records tier for the next load; never served empty. Else the store tier is pinned.
     */
    prove(version: VersionData, table: TableState): Promise<void> {
        if (table.unproven !== true) {
            return Promise.resolve();
        }

        table.proof ??= (async () => {
            const sets = await recordHistory(this.#app.durableStorage(), version.module);

            if (sets?.some((set) => set.name === table.name)) {
                pinTiers(this.#app.dataDir, version.module, { [table.name]: "records" });

                throw new HttpError(
                    409,
                    `web.data: table ${table.name} has stored records rows: it is pinned to the records tier now, and serves them once the module loads again.`,
                );
            }

            pinTiers(this.#app.dataDir, version.module, { [table.name]: "store" });
        })();

        return table.proof;
    }

    #declareStore(
        version: VersionData,
        manifest: ModuleManifest,
        defs: readonly OwnedTable[],
    ): void {
        const stores = this.stores as (OwnedStores & { declare?: unknown }) | undefined;

        if (stores === undefined) {
            throw new FeatureUnavailable("web.data.table", "owned stores are off here");
        }

        const own = version.store();

        // Mixed (the deprecation period): the module's `web.store` and its store-tier `web.data` tables are 1 store, with
        // other names (`bind`). The store binds only after the load, so its tables grow before anything opens.
        if (own !== undefined) {
            if (own.started || !own.waiting) {
                throw bad("web.data: the module's store opened before its tables were declared.");
            }

            const quota = own.spec.quotaMiB ?? manifest.data?.quotaMiB;

            (own as { spec: CheckedStoreSpec }).spec = checkStoreSpec(version.module, {
                optIn: true,
                purpose: own.spec.purpose,
                tables: [...own.spec.tables, ...defs],
                queries: own.spec.queries as never,
                durableIntents: true,
                ...(quota !== undefined && { quotaMiB: quota }),
            });

            return;
        }

        const spec = checkStoreSpec(version.module, {
            optIn: true,
            purpose: `The tables of ${version.module}.`,
            tables: defs,
            durableIntents: true,
            ...(manifest.data?.quotaMiB !== undefined && { quotaMiB: manifest.data.quotaMiB }),
        });
        const service = stores as unknown as {
            declare(seam: DepthWebPart, spec: ReturnType<typeof checkStoreSpec>): StoreBinding;
            disposed(binding: StoreBinding): void;
        };
        const binding = service.declare(version.seam, spec);

        version.part.disposers.push(() => service.disposed(binding));
    }

    // ─── Callers ──────────────────────────────────────────────────────────────

    /**
     * Checks a caller of the module's own table call: a live route request of this module (`steer` to write, and not a
     * GET), or a running tool call whose requester may steer.
     */
    async caller(
        version: VersionData,
        caller: DataCaller,
        write: boolean,
    ): Promise<{ user: User; call?: CallAudience; request?: WebRequest }> {
        if (isToolCall(caller)) {
            const call = await callAudience(this.#app, caller);

            return { user: call.requester, call };
        }

        const request = caller as WebRequest;
        const user = this.webs.request(request, write ? "steer" : "view", version.web);

        if (write && request.method === "GET") {
            throw refused("Use a non-GET request to change data.");
        }

        return { user, request };
    }

    // ─── Reads ────────────────────────────────────────────────────────────────

    /** The store's gated turns of `version`. */
    storeAccess(version: VersionData): StoreAccess {
        const binding = version.store();

        if (binding === undefined) {
            throw bad(`${version.module} has no store.`);
        }

        return storeAccess(binding, (line) => this.#app.log(line));
    }

    /** Rows of a store table (no access check: the caller's is done). */
    async storeRead(
        version: VersionData,
        table: TableState,
        op: AgentDataRead["op"],
    ): Promise<DataRow | DataPage | undefined> {
        const { use } = this.storeAccess(version);
        const def = table.def!;
        const schema = table.schema ?? schemaOfDef(def);

        if (op.kind === "get") {
            const key = storeKey(schema, op.key);

            return (await use((_entry, live) => tableOf(live, def).get(key as never, context))) as
                DataRow | undefined;
        }

        const built = storeQuery(def, schema, op.query);
        const limit = pageLimit(op.query?.limit);
        const page = await use((_entry, live) =>
            tableOf(live, def).page(
                built as never,
                limit,
                context,
                op.query?.after === undefined ? {} : { after: op.query.after },
            ),
        );

        return {
            rows: page.items as DataRow[],
            ...(page.next !== undefined && { after: page.next }),
        };
    }

    /** Rows of a records table with `access` (its audience filters the rows of a table with grants). */
    async recordsRead(
        version: VersionData,
        table: TableState,
        op: AgentDataRead["op"],
        access: ManagedAccess,
    ): Promise<DataRow | DataPage | undefined> {
        const { binding } = table.records!;
        const part = version.part;
        const handle = this.webs.stores.handle(
            part.module,
            part.records ?? [],
            binding,
            () => access,
        );

        return recordsOp(handle, {} as never, table, op);
    }

    /** Whether `principal` has `capability` on the knot `id` (hidden and missing: no). */
    async #knotAllows(
        principal: () => Promise<unknown>,
        id: unknown,
        capability: string,
    ): Promise<boolean> {
        const knots = this.#app.depth.knots;

        if (knots === undefined) {
            throw new FeatureUnavailable(
                "web.data",
                "knots are off, so a knot rule cannot be checked",
            );
        }

        if (typeof id !== "string") {
            return false;
        }

        try {
            const { envelope } = await knots.service.open((await principal()) as never, id);

            return envelope.access.capabilities.includes(capability);
        } catch (error) {
            if (error instanceof HttpError && (error.status === 404 || error.status === 403)) {
                return false;
            }

            throw error;
        }
    }

    /**
     * The rows of `result` that `allows` gives (all with no rule), with every field still there. `page`: the op was a
     * query, so `result` is a page; else it is 1 row, whatever its fields are named.
     */
    async #filter(
        result: DataRow | DataPage | undefined,
        allows: ((row: DataRow) => Promise<boolean>) | undefined,
        page: boolean,
    ): Promise<DataRow | DataPage | undefined> {
        if (result === undefined || allows === undefined) {
            return result;
        }

        if (!page) {
            return (await allows(result as DataRow)) ? result : undefined;
        }

        const rows: DataRow[] = [];
        const { rows: all, after } = result as DataPage;

        for (const row of all) {
            if (await allows(row)) {
                rows.push(row);
            }
        }

        return { rows, ...(after !== undefined && { after }) };
    }

    /**
     * The rows of `result` that `access` still sees, read again 1 by 1 by id: a grant revoked since the read takes its row
     * out. Only a records table with row grants has them; another table's rows stand as they are.
     */
    async #stillSeen(
        version: VersionData,
        table: TableState,
        result: DataRow | DataPage | undefined,
        access: ManagedAccess,
        page: boolean,
    ): Promise<DataRow | DataPage | undefined> {
        if (table.tier !== "records" || !table.grants) {
            return result;
        }

        return this.#filter(
            result,
            async (row) =>
                typeof row.id === "string" &&
                (await this.recordsRead(version, table, { kind: "get", key: row.id }, access)) !==
                    undefined,
            page,
        );
    }

    /**
     * A page cursor for a declared read: the store's own cursor holds the order values of the last row that it read,
     * which can be a hidden row, and keys that the reader may not read. The reader gets it sealed (AES-256-GCM, a key of
     * this process), bound to `scope`: it tells nothing, and only the same reader of the same table can use it.
     */
    #seal(cursor: string, scope: string): string {
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", this.#cursorKey, iv);

        cipher.setAAD(Buffer.from(scope));

        const sealed = Buffer.concat([cipher.update(cursor, "utf8"), cipher.final()]);

        return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64url");
    }

    /** The store's cursor in a sealed one (`#seal`). A cursor of another reader, table or run is refused. */
    #unseal(sealed: string, scope: string): string {
        try {
            const bytes = Buffer.from(sealed, "base64url");
            const decipher = createDecipheriv(
                "aes-256-gcm",
                this.#cursorKey,
                bytes.subarray(0, 12),
            );

            decipher.setAAD(Buffer.from(scope));
            decipher.setAuthTag(bytes.subarray(12, 28));

            return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString(
                "utf8",
            );
        } catch {
            throw new HttpError(409, "The cursor is not one of this read: start a new page.");
        }
    }

    /** The op with the store's cursor in the place of the sealed one that the reader gave. */
    #opened(op: AgentDataRead["op"], scope: string): AgentDataRead["op"] {
        if (op.kind !== "query" || op.query?.after === undefined) {
            return op;
        }

        if (typeof op.query.after !== "string") {
            throw bad("after is the cursor of the page before.");
        }

        return {
            kind: "query",
            query: { ...op.query, after: this.#unseal(op.query.after, scope) },
        };
    }

    /**
     * Only the declared fields of each row (and a records row's id, which is not a field), and a sealed cursor. `page`:
     * the op was a query. Nothing else of `result` goes back.
     */
    #project(
        result: DataRow | DataPage | undefined,
        spec: ReturnType<typeof readSpec>,
        records: boolean,
        page: boolean,
        scope: string,
    ): DataRow | DataPage | undefined {
        const project = (row: DataRow): DataRow => {
            const out: Record<string, unknown> = records ? { id: row.id } : {};

            for (const field of spec.fields) {
                if (Object.hasOwn(row, field)) {
                    out[field] = row[field];
                }
            }

            return out;
        };

        if (result === undefined) {
            return undefined;
        }

        if (!page) {
            return project(result as DataRow);
        }

        const { rows, after } = result as DataPage;

        return {
            rows: rows.map(project),
            ...(typeof after === "string" && { after: this.#seal(after, scope) }),
        };
    }

    /** A declared read's table, its rule, and its checks on the query (only declared fields filter or order). */
    #declared(
        side: "agent" | "browser",
        module: string,
        name: string,
        op: AgentDataRead["op"],
    ): {
        version: VersionData;
        table: TableState;
        spec: ReturnType<typeof readSpec>;
        rule: DataReadRule;
    } {
        const version = this.version(module);
        // The reads that the manifest declares, as Track B1 admits them (`declaredReads`).
        const read = declaredReads(version?.manifest(), side).get(name);

        if (version === undefined || read === undefined) {
            throw refused(`${module} does not declare reads of ${name} for the ${side}.`);
        }

        const table = version.resolve(name);

        if (table === undefined) {
            throw new HttpError(404, `${module} has no table ${name} now.`);
        }

        const fields = new Set(read.fields);

        if (op.kind === "query") {
            for (const field of [
                ...Object.keys(op.query?.where ?? {}),
                ...(op.query?.orderBy ?? []).map((each) => each.replace(/^-/, "")),
            ]) {
                if (!fields.has(field) && !(table.tier === "records" && field === "id")) {
                    throw refused(`${field} is not a field that this side may read.`);
                }
            }
        }

        // The table as it is stored decides, never the manifest alone: row grants only where the rows have them.
        const rule: DataReadRule =
            table.grants || read.knot !== undefined ? "per-row" : "owner-alone";

        return {
            version,
            table,
            spec: {
                fields: read.fields,
                ...(read.knot !== undefined && { knot: read.knot }),
                ...(read.tools !== undefined && { tools: read.tools }),
            },
            rule,
        };
    }

    async agentRead(read: AgentDataRead): Promise<DataRow | DataPage | undefined> {
        const live = read.live ?? (() => {});
        const [beforeRead, beforeAnswer] = DATA_READ_CHECKS;

        if (typeof read.request?.callId !== "string" || read.request.callId === "") {
            throw refused(
                "ctx.data reads only in a tool call: sections and hooks use ctx.serverCall.",
            );
        }

        const { version, table, spec, rule } = this.#declared(
            "agent",
            read.module,
            read.table,
            read.op,
        );

        if (spec.tools !== undefined && !spec.tools.includes(read.tool)) {
            throw refused(`The tool ${read.tool} may not read ${read.table}.`);
        }

        // Before the read: the step runs, the call runs, its requester may steer, and the audience.
        await live(beforeRead);

        const call = await callAudience(this.#app, read.request);

        try {
            const ownerAlone = (audience: CallAudience = call) =>
                audience.requester.role === "owner" && audience.others.length === 0;

            if (rule === "owner-alone" && !ownerAlone()) {
                throw refused(
                    `${read.table} has no row rule, so Pi reads it only when the owner alone sees the session.`,
                );
            }

            const principal = () => this.#app.depth.knots!.agent(read.request);
            const allows =
                spec.knot === undefined
                    ? undefined
                    : (row: DataRow) =>
                          this.#knotAllows(principal, row[spec.knot!.field], spec.knot!.capability);

            await this.prove(version, table);

            // The cursor binds the reader: the requester, with whom the session is shown to.
            const scope = JSON.stringify([
                "agent",
                read.module,
                read.table,
                call.requester.id,
                call.others.map((user) => user.id),
            ]);
            const op = this.#opened(read.op, scope);
            const page = op.kind === "query";
            const result =
                table.tier === "store"
                    ? await this.storeRead(version, table, op)
                    : await this.recordsRead(version, table, op, call.access);
            const allowed = await this.#filter(result, allows, page);

            // Before the answer: the same checks again, and each row's rule again.
            await live(beforeAnswer);

            const again = await callAudience(this.#app, read.request);

            try {
                if (
                    again.requester.id !== call.requester.id ||
                    again.others.map((user) => user.id).join() !==
                        call.others.map((user) => user.id).join() ||
                    (rule === "owner-alone" && !ownerAlone(again))
                ) {
                    throw refused("Who sees this session changed: read again.");
                }

                // Each row's grant again, for the audience now, then the knot rule again.
                const seen = await this.#stillSeen(version, table, allowed, again.access, page);

                return this.#project(
                    await this.#filter(seen, allows, page),
                    spec,
                    table.tier === "records",
                    page,
                    scope,
                );
            } finally {
                again.close();
            }
        } finally {
            call.close();
        }
    }

    browserWatchable(module: string, user: User, table: string): void {
        const { rule } = this.#declared("browser", module, table, { kind: "query" });

        if (rule === "owner-alone" && user.role !== "owner") {
            throw refused(`${table} has no row rule, so only the owner's tabs read it.`);
        }
    }

    async browserRead(read: BrowserDataRead): Promise<DataRow | DataPage | undefined> {
        const { version, table, spec, rule } = this.#declared(
            "browser",
            read.module,
            read.table,
            read.op,
        );

        const fresh = () => {
            const user = this.#app.config.userById(read.user.id);

            if (user === undefined || (rule === "owner-alone" && user.role !== "owner")) {
                throw refused(`${read.table} has no row rule, so only the owner's tabs read it.`);
            }

            return user;
        };

        const user = fresh();
        const scope = new ExtensionRequest(this.#app, user.id, "view");

        try {
            const allows =
                spec.knot === undefined
                    ? undefined
                    : (row: DataRow) =>
                          this.#knotAllows(
                              async () => this.#app.depth.knots!.person(fresh()),
                              row[spec.knot!.field],
                              spec.knot!.capability,
                          );
            const access = this.webs.sharingAccess(user, false, {
                snapshot: scope.snapshot,
                context: scope.context,
                commit: scope.commit,
            });

            await this.prove(version, table);

            const bound = JSON.stringify(["browser", read.module, read.table, user.id]);
            const op = this.#opened(read.op, bound);
            const page = op.kind === "query";
            const result =
                table.tier === "store"
                    ? await this.storeRead(version, table, op)
                    : await this.recordsRead(version, table, op, access);
            const allowed = await this.#filter(result, allows, page);

            // Before the answer: the person's role, each row's grant with their access now, and the knot rule again.
            const now = fresh();
            const later = new ExtensionRequest(this.#app, now.id, "view");

            try {
                const seen = await this.#stillSeen(
                    version,
                    table,
                    allowed,
                    this.webs.sharingAccess(now, false, {
                        snapshot: later.snapshot,
                        context: later.context,
                        commit: later.commit,
                    }),
                    page,
                );

                return this.#project(
                    await this.#filter(seen, allows, page),
                    spec,
                    table.tier === "records",
                    page,
                    bound,
                );
            } finally {
                later.close();
            }
        } finally {
            scope.close();
        }
    }

    // ─── Changes ──────────────────────────────────────────────────────────────

    changed(module: string, table: string): void {
        for (const listener of [...this.#listeners]) {
            try {
                listener(module, table);
            } catch (error) {
                this.#app.log(`A data watch failed: ${describe(error)}`);
            }
        }
    }

    onChanged(listener: (module: string, table: string) => void): () => void {
        this.#listeners.add(listener);

        return () => {
            this.#listeners.delete(listener);
        };
    }

    readonly #gone = new Set<(tab: object) => void>();

    tabGone(tab: object): void {
        for (const listener of [...this.#gone]) {
            listener(tab);
        }
    }

    onTabGone(listener: (tab: object) => void): () => void {
        this.#gone.add(listener);

        return () => {
            this.#gone.delete(listener);
        };
    }

    async close(): Promise<void> {
        this.#closed = true;
        this.#unhook();
        this.#listeners.clear();
    }
}

/** A records read through `handle`: 1 row by id, or 1 page. */
async function recordsOp(
    handle: Pick<ConversationRecords, "query">,
    caller: DataCaller,
    table: TableState,
    op: AgentDataRead["op"],
): Promise<DataRow | DataPage | undefined> {
    if (op.kind === "get") {
        const result = await handle.query(caller, { id: recordId(op.key as never), limit: 1 });

        return result.rows[0] === undefined ? undefined : flatRow(result.rows[0]);
    }

    return recordPage(handle, caller, table.schema ?? { version: 1, fields: {} }, op.query);
}

/** A table schema with no field checks, for a store table that `web.store` declared (beta 4). */
function schemaOfDef(def: OwnedTable): DataTableSchema {
    const shape = def as unknown as { key?: readonly string[]; columns?: Record<string, unknown> };

    return {
        version: def.version,
        key: shape.key ?? ["id"],
        fields: Object.fromEntries(Object.keys(shape.columns ?? {}).map((name) => [name, "json"])),
    };
}

const isToolCall = (caller: unknown): caller is ToolCallRef =>
    typeof caller === "object" &&
    caller !== null &&
    !("method" in caller) &&
    "taskId" in caller &&
    "callId" in caller;

/** The app's data engine. */
export function createDataService(app: unknown): DataService | undefined {
    return new DataEngine(app as PocketApp);
}

/**
 * Tells the data engine the `web` of a version that loads (the records tier declares its tables with `web.records`).
 * `registerOwnedStoreOnWeb` calls it until `ExtensionWebs.stage` does (a seam change, see the Track A1 report).
 */
export function bindDataWeb(web: ExtensionWeb, seam: DepthWebPart): void {
    const engine = seam.webs.data as DataEngine | undefined;

    if (engine instanceof DataEngine) {
        engine.track(seam).web = web;
    }
}

/**
 * The end of a module version's load (`reload.ts`): `web.data` declares the tables of its plan that the module's own
 * `web.records` and `web.store` did not take (`DataEngine.bind`). Nothing with no `web.data.table` call.
 */
export function bindWebData(part: WebPart): void {
    const version = part.depth.get(DATA_PART_KEY);

    if (version instanceof VersionData && version.seam.webs.data instanceof DataEngine) {
        version.seam.webs.data.bind(version);
    }
}

/** `web.data` of 1 module version. `data`: the app's engine. */
export function webData(
    seam: DepthWebPart,
    data: DataService | undefined,
    web?: () => ExtensionWeb,
): WebData {
    const engine = data instanceof DataEngine ? data : undefined;
    const unavailable = (member: string) => new FeatureUnavailable(`web.data.${member}`);

    if (engine === undefined) {
        return Object.freeze({
            table: () => {
                throw unavailable("table");
            },
            transaction: () => Promise.reject(unavailable("transaction")),
            job: () => Promise.reject(unavailable("job")),
            onReady: () => {
                throw unavailable("onReady");
            },
        });
    }

    const version = () => {
        const tracked = engine.track(seam);

        tracked.web ??= web?.();

        return tracked;
    };

    const members: WebData = {
        table: <R extends DataRow = DataRow>(name: string): DataTable<R> => {
            seam.open("data.table");

            const own = version();

            engine.declare(own);

            if (
                !own.plan!.defs.some(([each]) => each === name) &&
                !own.plan!.options.some(([each]) => each === name)
            ) {
                throw bad(
                    `web.data.table: ${name} is not in the tables of ${seam.module}'s manifest.`,
                );
            }

            const api = takenNames(own).get(name);

            if (api !== undefined) {
                throw bad(
                    `web.data.table: ${name} is taken by ${api} already: a name has 1 API. Use web.data.table or ${api} for it, not both.`,
                );
            }

            own.asked.add(name);

            return tableHandle<R>(engine, own, name);
        },
        transaction: (caller, writes) => dataWrites(engine, version(), caller, writes),
        job: (key, writes) => dataJob(engine, version(), key, writes),
        onReady: (ready) => {
            if (typeof ready !== "function") {
                throw bad("web.data.onReady takes a function.");
            }

            const own = version();

            if (own.readied || own.live()) {
                queueMicrotask(() => engine.runReady(own, ready));
            } else {
                own.readies.push(ready);
            }
        },
    };

    return Object.freeze(members);
}

/** The state of the table `name` of a live version: it is declared at the end of the load (`DataEngine.bind`). */
function stateOf(version: VersionData, name: string): TableState {
    const table = version.tables.get(name);

    if (table === undefined) {
        throw loading();
    }

    return table;
}

/** The handle of 1 table of a version (`DataTable`). */
function tableHandle<R extends DataRow>(
    engine: DataEngine,
    version: VersionData,
    name: string,
): DataTable<R> {
    const handle: DataTable<R> = Object.freeze({
        name,
        get: async (caller: DataCaller, key: string | readonly unknown[]) => {
            version.requireLive();

            const table = stateOf(version, name);

            return (await read(engine, version, table, caller, { kind: "get", key })) as
                R | undefined;
        },
        query: async (caller: DataCaller, request?: DataQuery<R>) => {
            version.requireLive();

            const table = stateOf(version, name);

            return (await read(engine, version, table, caller, {
                kind: "query",
                ...(request !== undefined && { query: request as DataQuery }),
            })) as DataPage<R>;
        },
        put: (caller: DataCaller, row: R) =>
            dataWrites(engine, version, caller, (tx) => tx.put(handle, row)),
        delete: (caller: DataCaller, key: string | readonly unknown[]) =>
            dataWrites(engine, version, caller, (tx) => tx.delete(handle, key)),
        watch: (request: DataQuery<R>, listener: (event: DataWatchEvent<R>) => void) =>
            watchTable(engine, version, name, request as DataQuery, listener as never),
    });

    version.handles.set(handle, name);

    return handle;
}

/** The module's own read of its table, for `caller`. */
async function read(
    engine: DataEngine,
    version: VersionData,
    table: TableState,
    caller: DataCaller,
    op: AgentDataRead["op"],
): Promise<DataRow | DataPage | undefined> {
    if (table.tier === "store") {
        await engine.caller(version, caller, false);
        await engine.prove(version, table);

        return engine.storeRead(version, table, op);
    }

    if (!isToolCall(caller)) {
        engine.webs.request(caller as WebRequest, "view", version.web);

        return recordsOp(table.records!.handle, caller, table, op);
    }

    const call = await callAudience(engine.app, caller);

    try {
        // As `web.records` for a tool: a collection with no row grants only for the owner alone.
        if (!table.grants && (call.requester.role !== "owner" || call.others.length > 0)) {
            throw refused("This call cannot use these records.");
        }

        return await engine.recordsRead(version, table, op, call.access);
    } finally {
        call.close();
    }
}

// ─── Writes (contract 2) ──────────────────────────────────────────────────────

/** 1 write of a transaction or a job, as the module gave it. */
type Write =
    | { readonly kind: "put"; readonly table: TableState; readonly row: DataRow }
    | {
          readonly kind: "delete";
          readonly table: TableState;
          readonly key: string | readonly unknown[];
      }
    | {
          readonly kind: "summary";
          readonly type: string;
          readonly id: string;
          readonly summary: Readonly<Record<string, string | number | boolean>>;
      };

/** An idempotency key of a job: it becomes an op id (`job:<key>`). */
const KEY = /^[A-Za-z0-9_:-]{1,160}$/;

/** What a set-aside transaction or job rejects with: its outcome and key, for the owner's Data tab. */
export class DataSetAside extends HttpError {
    readonly outcome = "set-aside";
    readonly key: string;

    constructor(key: string, cause: unknown) {
        super(
            cause instanceof HttpError ? cause.status : 409,
            `set-aside: ${key}: ${describe(cause)}`,
        );
        this.key = key;
    }
}

/** Runs the module's `writes` with a `DataWrites` that only records what it asks for. Nothing is written here. */
async function collect(
    version: VersionData,
    writes: (tx: import("./api/data.ts").DataJobWrites) => unknown,
    job: boolean,
    read?: (table: TableState, op: AgentDataRead["op"]) => Promise<DataRow | DataPage | undefined>,
): Promise<Write[]> {
    if (typeof writes !== "function") {
        throw bad("Give a function that writes.");
    }

    const list: Write[] = [];
    let open = true;

    const tableOfHandle = (handle: unknown): TableState => {
        const name =
            typeof handle === "object" && handle !== null ? version.handles.get(handle) : undefined;
        const table = name === undefined ? undefined : version.tables.get(name);

        if (!open) {
            throw bad("This transaction has ended: write in its function, before it returns.");
        }

        if (table === undefined) {
            throw bad("Write the tables that this version of the module got from web.data.table.");
        }

        if (job && !table.plain) {
            throw bad(
                `A job writes only tables with no row grants and no references: ${table.name} needs a person's request (web.data.transaction).`,
            );
        }

        if (job && table.schema?.scope === "conversation") {
            throw bad(`A job has no session: ${table.name} is a table of each session.`);
        }

        return table;
    };

    await writes(
        Object.freeze({
            put: (handle: unknown, row: DataRow) => {
                const table = tableOfHandle(handle);

                if (typeof row !== "object" || row === null || Array.isArray(row)) {
                    throw bad("A row is an object of its fields.");
                }

                list.push({ kind: "put", table, row: structuredClone(row) });
            },
            delete: (handle: unknown, key: string | readonly unknown[]) => {
                list.push({
                    kind: "delete",
                    table: tableOfHandle(handle),
                    key: structuredClone(key),
                });
            },
            // A job's reads (no person's request: the module's own server code, as beta 4's `web.store`). Only the
            // tables that a job may write, and a query only on an index.
            ...(read !== undefined && {
                get: async (handle: unknown, key: string | readonly unknown[]) =>
                    read(tableOfHandle(handle), { kind: "get", key }),
                query: async (handle: unknown, query?: DataQuery) => {
                    const table = tableOfHandle(handle);

                    indexed(table, query);

                    return read(table, {
                        kind: "query",
                        ...(query !== undefined && { query }),
                    });
                },
            }),
            knot: (type: unknown) => {
                const name =
                    typeof type === "string"
                        ? type
                        : typeof type === "object" && type !== null
                          ? (type as { type?: unknown }).type
                          : undefined;

                if (typeof name !== "string" || name === "") {
                    throw bad("tx.knot takes a knot type of this module.");
                }

                // Only a summary: a job or a transaction never changes grants, places, owners, links or a knot's life.
                return Object.freeze({
                    summary: (id: string, summary: Readonly<Record<string, unknown>>) => {
                        if (!open) {
                            throw bad(
                                "This transaction has ended: write in its function, before it returns.",
                            );
                        }

                        if (
                            typeof id !== "string" ||
                            typeof summary !== "object" ||
                            summary === null
                        ) {
                            throw bad(
                                "tx.knot(type).summary takes a knot id and an object of fields.",
                            );
                        }

                        list.push({
                            kind: "summary",
                            type: name,
                            id,
                            summary: structuredClone(summary) as Record<
                                string,
                                string | number | boolean
                            >,
                        });
                    },
                });
            },
        }) as never,
    );
    open = false;

    return list;
}

/** The host intents of the writes that are not store rows: 1 `record.applyChanges` per records table, and summaries. */
function intentsOf(
    writes: readonly Write[],
    conversationId: number | undefined,
): DurableIntentOp[] {
    const byTable = new Map<TableState, unknown[]>();
    const intents: DurableIntentOp[] = [];

    for (const write of writes) {
        if (write.kind === "summary") {
            intents.push({
                kind: "knot.upsertSummary",
                knotId: write.id as never,
                summary: write.summary,
            });
            continue;
        }

        if (write.table.tier !== "records") {
            continue;
        }

        const changes = byTable.get(write.table) ?? [];

        changes.push(
            write.kind === "put" ? putChange(write.row) : { remove: recordId(write.key as never) },
        );
        byTable.set(write.table, changes);
    }

    for (const [table, changes] of byTable) {
        intents.unshift({
            kind: "record.applyChanges",
            collection: table.name,
            ...(table.schema?.scope === "conversation" &&
                conversationId !== undefined && { conversationId }),
            changes: changes as never,
        });
    }

    return intents;
}

let lastMs = 0;
let sequence = 0;

/**
 * A host-made row id: a UUID of version 7, whose first 48 bits are the time in ms and the next 12 a counter in that
 * ms. So the ids sort in the order the host made them, and a query in key order gives the rows in that order.
 */
export function newRowId(): string {
    const now = Date.now();

    sequence = now === lastMs ? sequence + 1 : 0;
    lastMs = now;

    const bytes = new Uint8Array(16);

    crypto.getRandomValues(bytes);

    let ms = now;

    for (let at = 5; at >= 0; at--) {
        bytes[at] = ms % 256;
        ms = Math.floor(ms / 256);
    }

    bytes[6] = 0x70 | ((sequence >> 8) & 0x0f);
    bytes[7] = sequence & 0xff;
    bytes[8] = 0x80 | (bytes[8]! & 0x3f);

    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Writes the store rows of `writes` in the store transaction of step 1. */
function storeRows(writes: readonly Write[]): (tx: OwnedStoreTx) => Promise<void> {
    return async (tx) => {
        for (const write of writes) {
            if (write.kind === "summary" || write.table.tier !== "store") {
                continue;
            }

            const schema = write.table.schema ?? schemaOfDef(write.table.def!);

            if (write.kind === "delete") {
                tx.delete(write.table.def!, storeKey(schema, write.key) as never);
                continue;
            }

            const key = tableKey(schema);
            const row =
                key.length === 1 && key[0] === "id" && write.row.id === undefined
                    ? { ...write.row, id: newRowId() }
                    : write.row;

            tx.put(write.table.def!, row as never);
        }
    };
}

/** The outcome of a journaled operation as `web.data` answers it. */
function answer(key: string, outcome: JournalOutcome<unknown>): DataResult {
    switch (outcome.outcome) {
        case "applied":
        case "waiting":
            return { outcome: outcome.outcome, key };
        case "set-aside":
            throw new DataSetAside(key, outcome.error);
        default:
            throw outcome.error;
    }
}

/**
 * The records history of a collection must be stored before a host intent can change it (`record.applyChanges`): the
 * host commits it, with `access`, and no row.
 */
async function storeHistory(
    engine: DataEngine,
    version: VersionData,
    tables: readonly TableState[],
    access: () => ManagedAccess,
): Promise<void> {
    const missing = tables.filter((table) => table.records!.binding.stored === undefined);

    if (missing.length > 0) {
        await engine.webs.stores.commitHistory(
            version.module,
            version.part.records ?? [],
            missing.map((table) => table.name),
            () => access(),
        );
    }
}

/** The owner's access to the module's records, for a job: the host acts, with no person's request. */
function hostAccess(engine: DataEngine): { access: ManagedAccess; close: () => void } {
    const owner = engine.app.config.users.find((user) => user.role === "owner")!;
    const scope = new ExtensionRequest(engine.app, owner.id, "owner");

    return {
        access: {
            audience: { actor: owner.id, owner: true, manage: true },
            context: scope.context,
            snapshot: scope.snapshot,
            commit: scope.commit,
        },
        close: scope.close,
    };
}

/**
 * 1 Durable commit of host intents, for a module with no store: records changes of plain tables and knot summaries,
 * with the op recorded in the module's ledger (`pocket.store-op-ledger.<module>`) and a job's key in a document of its
 * own (`pocket.data-job-key.<module>`), so its key is used for good.
 */
async function durableOnly(
    engine: DataEngine,
    module: string,
    op: string,
    intents: readonly DurableIntentOp[],
): Promise<DataOutcomeOf> {
    const harness = engine.app.harness;
    const executors = intents.map((intent) => engine.executor(intent.kind));

    for (const [index, intent] of intents.entries()) {
        executors[index]!.check(module, intent);
        await executors[index]!.precheck?.(harness as never, module, intent);
    }

    const applied = await harness.commit(async (tx) => {
        const ledger = await tx.doc(storeOpLedgerDoc(module));

        if (ledgerEntry(ledger, op) !== undefined || !(await useJobKey(tx, module, op))) {
            return false;
        }

        for (const [index, intent] of intents.entries()) {
            await executors[index]!.apply(tx as never, module, intent);
            recordLedgerOp(
                ledger,
                { op: opOf(op, index), opSeq: ledger.lastOpSeq + 1 },
                { deferTrim: false, keep: new Set() },
            );
        }

        if (intents.length === 0) {
            recordLedgerOp(
                ledger,
                { op, opSeq: ledger.lastOpSeq + 1 },
                { deferTrim: false, keep: new Set() },
            );
        }

        return true;
    }, context);

    if (applied) {
        for (const [index, intent] of intents.entries()) {
            try {
                executors[index]!.committed?.(module, intent);
            } catch (error) {
                engine.app.log(`${module}: after op ${op}: ${describe(error)}`);
            }
        }
    }

    return applied ? "applied" : "used";
}

type DataOutcomeOf = "applied" | "used";

/** `web.data.transaction`, and a table's `put` and `delete`. */
async function dataWrites(
    engine: DataEngine,
    version: VersionData,
    caller: DataCaller,
    writes: (tx: import("./api/data.ts").DataWrites) => unknown,
): Promise<DataResult> {
    version.requireLive();

    // The person's access, before any write.
    const who = await engine.caller(version, caller, true);

    try {
        const list = await collect(version, writes, false);

        await proveAll(engine, version, list);
        const key = randomUUID();
        const store = list.some(
            (write) => write.kind !== "summary" && write.table.tier === "store",
        );
        const summaries = list.some((write) => write.kind === "summary");
        const records = [
            ...new Set(
                list.flatMap((write) =>
                    write.kind !== "summary" && write.table.tier === "records" ? [write.table] : [],
                ),
            ),
        ];
        const linked = records.filter((table) => !table.plain);

        version.requireLive();

        if (linked.length > 0 && (store || summaries)) {
            throw bad(
                `A transaction that writes ${linked.map((table) => table.name).join(", ")} (row grants or references) writes only records tables: those need a person's request, and the host cannot replay them after a crash.`,
            );
        }

        // A tool's call reads and writes a table with no row grants only for the owner alone, as `web.records` does.
        if (
            who.call !== undefined &&
            records.some((table) => !table.grants) &&
            (who.call.requester.role !== "owner" || who.call.others.length > 0)
        ) {
            throw refused("This call cannot use these records.");
        }

        if (list.length === 0) {
            return { outcome: "applied", key };
        }

        // Records alone: 1 Durable transaction with the request's checks, as `saveRecords`. No intent.
        if (!store && !summaries) {
            await saveRecords(engine, version, caller, who.call, list, records);

            return { outcome: "applied", key };
        }

        const source =
            who.call !== undefined ? who.call.access.source : requestSource(engine, who.request!);

        // The caller's access was checked above; the host stores the records history of a table that has none yet.
        const host = who.call === undefined ? hostAccess(engine) : undefined;

        try {
            await storeHistory(engine, version, records, () => who.call?.access ?? host!.access);
        } finally {
            host?.close();
        }

        const intents = intentsOf(list, source === undefined ? undefined : Number(source));

        return await journaled(engine, version, `tx:${key}`, key, intents, list);
    } finally {
        who.call?.close();
    }
}

/** Proves the tier of each table that `list` writes (`DataEngine.prove`), before any write. */
async function proveAll(engine: DataEngine, version: VersionData, list: readonly Write[]) {
    for (const write of list) {
        if (write.kind !== "summary") {
            await engine.prove(version, write.table);
        }
    }
}

/** Tells the watches of each store table that `list` wrote (the records tier tells its own, `record-watch.ts`). */
function changedTables(engine: DataEngine, version: VersionData, list: readonly Write[]): void {
    const names = new Set(
        list.flatMap((write) =>
            write.kind === "summary" || write.table.tier !== "store" ? [] : [write.table.name],
        ),
    );

    for (const name of names) {
        engine.changed(version.module, name);
    }
}

/** The session of a conversation route's request, if it has one. */
function requestSource(engine: DataEngine, request: WebRequest): ConversationId | undefined {
    try {
        return engine.webs.source(request as never);
    } catch {
        return undefined;
    }
}

/** Records alone: 1 Durable transaction through the records' own checks (`saveRecords`), retried on a new revision. */
async function saveRecords(
    engine: DataEngine,
    version: VersionData,
    caller: DataCaller,
    call: CallAudience | undefined,
    list: readonly Write[],
    tables: readonly TableState[],
): Promise<void> {
    const part = version.part;

    for (let attempt = 0; ; attempt++) {
        const batch: Record<string, { revision: string; changes: unknown[] }> = {};

        for (const table of tables) {
            const handle =
                call === undefined
                    ? table.records!.handle
                    : engine.webs.stores.handle(
                          part.module,
                          part.records ?? [],
                          table.records!.binding,
                          () => call.access,
                      );
            const { revision } = await handle.query(caller as never, { limit: 1 });

            batch[table.name] = {
                revision,
                changes: list.flatMap((write) =>
                    write.kind === "summary" || write.table !== table
                        ? []
                        : [
                              write.kind === "put"
                                  ? putChange(write.row)
                                  : { remove: recordId(write.key as never) },
                          ],
                ),
            };
        }

        try {
            if (call === undefined) {
                await version.web!.saveRecords(caller as WebRequest, batch as never);
            } else {
                await engine.webs.stores.save(
                    part.module,
                    part.records ?? [],
                    batch as never,
                    () => call.access,
                );
            }

            return;
        } catch (error) {
            // Another write changed a revision between the read and the save: read and try again.
            if (!(error instanceof HttpError && error.status === 409) || attempt >= 4) {
                throw error;
            }
        }
    }
}

/**
 * A journaled operation (store rows, plain records tables, knot summaries): through the store's intent journal in the
 * frozen order when the module has a store, else in 1 Durable commit.
 */
async function journaled(
    engine: DataEngine,
    version: VersionData,
    op: string,
    key: string,
    intents: readonly DurableIntentOp[],
    list: readonly Write[],
): Promise<DataResult> {
    const binding = version.store();

    if (binding === undefined || binding.waiting) {
        if (list.some((write) => write.kind !== "summary" && write.table.tier === "store")) {
            throw new HttpError(503, `The store of ${version.module} is not open.`);
        }

        // A used op (a job's key that another call took meanwhile) is applied already.
        await durableOnly(engine, version.module, op, intents);
        changedTables(engine, version, list);

        return { outcome: "applied", key };
    }

    const outcome = await engine.storeAccess(version).journal({ op, intents }, storeRows(list));

    if (outcome.outcome === "refused" && isUsed(outcome.error)) {
        return (await usedOutcome(engine, version, op, key)) ?? { outcome: "applied", key };
    }

    if (outcome.outcome !== "refused") {
        changedTables(engine, version, list);
    }

    return answer(key, outcome);
}

const isUsed = (error: unknown) =>
    error instanceof HttpError &&
    error.status === 409 &&
    /is the id of an earlier op/.test(error.message);

/**
 * The first outcome of a used key; undefined for a new one. The store knows the keys that wait or are set aside. The
 * ledger keeps only its newest ops, so the key's own document answers for every key that Durable applied.
 */
async function usedOutcome(
    engine: DataEngine,
    version: VersionData,
    op: string,
    key: string,
): Promise<DataResult | undefined> {
    const binding = version.store();
    const { harness } = engine.app;
    let outcome: "applied" | "waiting" | "set-aside" | undefined;

    if (binding !== undefined && !binding.waiting) {
        outcome = await engine.storeAccess(version).use((entry) => entry.journal.outcome(op));
    } else {
        const ledger = await harness.snapshot(storeOpLedgerDoc(version.module), context);

        outcome =
            ledger !== undefined && ledgerEntry(ledger, op) !== undefined ? "applied" : undefined;
    }

    if (outcome === "set-aside") {
        throw new DataSetAside(key, new HttpError(409, "its Durable change was refused"));
    }

    if (
        outcome === undefined &&
        (await harness.snapshot(jobKeyDoc(version.module), op, context)) !== undefined
    ) {
        outcome = "applied";
    }

    return outcome && { outcome, key };
}

/** `web.data.job`: work with no request. Writes only plain tables and knot summaries; a used key answers again. */
async function dataJob(
    engine: DataEngine,
    version: VersionData,
    given: string | undefined,
    writes: (tx: import("./api/data.ts").DataJobWrites) => unknown,
): Promise<DataResult> {
    const key = given ?? randomUUID();

    if (typeof key !== "string" || !KEY.test(key)) {
        throw bad("A job's key has 1 to 160 letters, digits, '_', ':' or '-'.");
    }

    version.requireLive();

    const op = `job:${key}`;

    // A used key never applies again: it answers with its first outcome, and its writes do not run.
    if (given !== undefined) {
        const known = await usedOutcome(engine, version, op, key);

        if (known !== undefined) {
            return known;
        }
    }

    const list = await collect(version, writes, true, (table, op) =>
        jobRead(engine, version, table, op),
    );

    // Reads alone, with no key: nothing to write, and nothing to record.
    if (list.length === 0 && given === undefined) {
        return { outcome: "applied", key };
    }

    await proveAll(engine, version, list);
    const records = [
        ...new Set(
            list.flatMap((write) =>
                write.kind !== "summary" && write.table.tier === "records" ? [write.table] : [],
            ),
        ),
    ];

    version.requireLive();

    if (records.length > 0) {
        const host = hostAccess(engine);

        try {
            await storeHistory(engine, version, records, () => host.access);
        } finally {
            host.close();
        }
    }

    return journaled(engine, version, op, key, intentsOf(list, undefined), list);
}

/** A read of a job: the module's own table, with no person's request (the host's access to its records). */
async function jobRead(
    engine: DataEngine,
    version: VersionData,
    table: TableState,
    op: AgentDataRead["op"],
): Promise<DataRow | DataPage | undefined> {
    version.requireLive();
    await engine.prove(version, table);

    if (table.tier === "store") {
        return engine.storeRead(version, table, op);
    }

    const host = hostAccess(engine);

    try {
        return await engine.recordsRead(version, table, op, host.access);
    } finally {
        host.close();
    }
}

/**
 * A job queries only on an index: its `where` fields are the first fields of an index (or of the key), in any order,
 * and its `orderBy` fields come next in that index, in order.
 */
function indexed(table: TableState, query: DataQuery | undefined): void {
    const schema = table.schema;
    const where = Object.keys(query?.where ?? {});
    const order = orderOf(query?.orderBy).fields;
    const key = schema === undefined || table.tier === "records" ? ["id"] : tableKey(schema);
    const indexes = [key, ...Object.values(schema?.indexes ?? {})];
    const served = indexes.some((fields) => {
        const head = fields.slice(0, where.length);

        return (
            head.length === where.length &&
            where.every((field) => head.includes(field)) &&
            order.every((field, at) => fields[where.length + at] === field)
        );
    });

    if (!served) {
        throw bad(
            `A job queries ${table.name} only on an index: its where fields first, then its orderBy fields, as an index of the manifest lists them.`,
        );
    }
}

/** `DataTable.watch`: "changed" events for both tiers (row deltas are the browser's `pocket.data.watch`). */
function watchTable(
    engine: DataEngine,
    version: VersionData,
    name: string,
    _request: DataQuery,
    listener: (event: DataWatchEvent) => void,
): () => void {
    if (typeof listener !== "function") {
        throw bad("watch takes a function.");
    }

    let stopped = false;

    const tell = () => {
        if (!stopped && !version.part.disposed) {
            try {
                listener({ type: "changed" });
            } catch (error) {
                engine.app.log(`${version.module}: a watch of ${name} failed: ${describe(error)}`);
            }
        }
    };

    const unlisten = engine.onChanged((module, changed) => {
        if (module === version.module && (changed === name || changed === "")) {
            tell();
        }
    });

    const stop = () => {
        stopped = true;
        unlisten();
    };

    version.part.disposers.push(stop);

    return stop;
}
