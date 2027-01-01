/**
 * `/api/data/*` (beta 5 design §2.1 and §4): `pocket.data` of the tabs, and the owner's Data tab of each app. No module
 * code runs for any of them.
 *
 * - `POST /<module>/read` `{ table, op }`: a declared read (`browser.reads`) for the person of the tab (contract 1).
 * - `POST /<module>/watch` `{ table, connection, watchId }`: the tab hears `records.delta` events `{ watchId, kind:
 *   "data", seq }` when the table changes, with the same checks as a read; `DELETE /<module>/watch/<watchId>` stops.
 * - `GET /<module>` (owner): the module's tables, their tiers and pins, its store's size and quota, and the changes that
 *   wait or were set aside, with the key that made each.
 * - `POST /<module>/changes` `{ op, action: "retry" | "discard" }` (owner): Retry (the same op, through the 4-case rule,
 *   so never twice) or Discard of a set-aside or waiting change.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { DataQuery } from "../api/data.ts";
import type { DataService } from "../data-web.ts";
import { TIER_PINS_FILE } from "../data-web.ts";
import { FeatureUnavailable, HttpError } from "../errors.ts";
import { mayUse } from "../extension-web.ts";
import { ledgerEntry } from "../owned-store-docs.ts";
import { checkStoreModule, storeFolder } from "../owned-store-paths.ts";
import type { Client } from "../room.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const MODULE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const WATCH = /^[A-Za-z0-9_-]{1,64}$/;
/** The most data watches of 1 tab. */
const MOST_WATCHES = 32;

type Watch = { client: Client; module: string; table: string; seq: number };

/** The tabs' data watches, by tab and watch id. */
const watches = new WeakMap<DataService, Map<Client, Map<string, Watch>>>();

function watchesOf(data: DataService): Map<Client, Map<string, Watch>> {
    let all = watches.get(data);

    if (all === undefined) {
        const made = new Map<Client, Map<string, Watch>>();

        all = made;
        watches.set(data, made);
        data.onTabGone((tab) => made.delete(tab as Client));
        data.onChanged((module, table) => {
            for (const [client, own] of made) {
                for (const [watchId, watch] of own) {
                    if (watch.module !== module || (table !== "" && watch.table !== table)) {
                        continue;
                    }

                    try {
                        // The same checks as a read, for the tab's person now: a watch that they lost goes.
                        data.browserWatchable(module, client.user, watch.table);
                        client.send("records.delta", { watchId, kind: "data", seq: ++watch.seq });
                    } catch {
                        own.delete(watchId);
                        client.send("records.delta", {
                            watchId,
                            kind: "revoked",
                            seq: ++watch.seq,
                        });
                    }
                }
            }
        });
    }

    return all;
}

function readOp(
    value: unknown,
): { kind: "get"; key: string | unknown[] } | { kind: "query"; query?: DataQuery } {
    const op = value as { kind?: unknown; key?: unknown; query?: unknown } | undefined;

    if (op?.kind === "get" && (typeof op.key === "string" || Array.isArray(op.key))) {
        return { kind: "get", key: op.key };
    }

    if (
        op?.kind === "query" &&
        (op.query === undefined || (typeof op.query === "object" && op.query !== null))
    ) {
        return { kind: "query", ...(op.query !== undefined && { query: op.query as DataQuery }) };
    }

    throw new HttpError(400, 'Give an op: { kind: "get", key } or { kind: "query", query }.');
}

/** `parts`: the path after `/api/data/`. */
export async function dataRoutes(
    route: ApiRequest,
    parts: string[],
    data: DataService | undefined,
): Promise<void> {
    const { app, request, response, user } = route;
    const method = request.method ?? "GET";
    const [module, action, extra] = parts;

    if (data === undefined) {
        throw new FeatureUnavailable("/api/data");
    }

    if (module === undefined || !MODULE.test(module)) {
        throw new HttpError(404, "Not found");
    }

    // `pocket.data`: the module's browser part must be one that this person's tabs load.
    if (action === "read" || action === "watch") {
        const client = app.webs.clientPart(module)?.client;

        if (client === undefined || !mayUse(user, client.access)) {
            throw new HttpError(403, "Your tabs do not load this module.");
        }
    }

    if (action === "read" && extra === undefined && method === "POST") {
        const body = await readJson<{ table?: unknown; op?: unknown }>(request);

        if (typeof body.table !== "string" || !NAME.test(body.table)) {
            throw new HttpError(400, "Give a table.");
        }

        const result = await data.browserRead({
            module,
            user,
            table: body.table,
            op: readOp(body.op),
        });

        return json(
            response,
            200,
            readOp(body.op).kind === "get" ? { row: result ?? null } : result,
        );
    }

    if (action === "watch" && extra === undefined && method === "POST") {
        const body = await readJson<{ table?: unknown; connection?: unknown; watchId?: unknown }>(
            request,
        );

        if (
            typeof body.table !== "string" ||
            !NAME.test(body.table) ||
            typeof body.watchId !== "string" ||
            !WATCH.test(body.watchId) ||
            typeof body.connection !== "string"
        ) {
            throw new HttpError(400, "Give a table, the tab's connection and a watch id.");
        }

        const client = [...app.clients].find(
            (tab) => tab.connection === body.connection && tab.user.id === user.id,
        );

        if (client === undefined) {
            throw new HttpError(409, "The tab's event stream is not open: watch again once it is.");
        }

        data.browserWatchable(module, user, body.table);

        const all = watchesOf(data);
        const own = all.get(client) ?? new Map<string, Watch>();

        if (!own.has(body.watchId) && own.size >= MOST_WATCHES) {
            throw new HttpError(429, `A tab watches ${MOST_WATCHES} tables at most.`);
        }

        own.set(body.watchId, { client, module, table: body.table, seq: 0 });
        all.set(client, own);

        const live = data.version(module)?.manifest()?.data?.tables?.[body.table]?.live;

        return json(response, 200, { seq: 0, live: live === "deltas" ? "deltas" : "changes" });
    }

    if (action === "watch" && extra !== undefined && WATCH.test(extra) && method === "DELETE") {
        const connection = route.url.searchParams.get("connection");

        for (const [client, own] of watchesOf(data)) {
            if (client.connection === connection && client.user.id === user.id) {
                own.delete(extra);
            }
        }

        return json(response, 200, { ok: true });
    }

    // The owner's Data tab.
    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can do that");
    }

    const stores = app.depth.ownedStores;

    if (action === undefined && method === "GET") {
        const version = data.version(module);
        const declared = version?.manifest()?.data;
        let pins: Record<string, string> = {};

        try {
            pins =
                (
                    JSON.parse(readFileSync(join(app.dataDir, TIER_PINS_FILE), "utf8")) as {
                        modules?: Record<string, Record<string, string>>;
                    }
                ).modules?.[module] ?? {};
        } catch {
            // None yet.
        }

        checkStoreModule(module);

        const hasStore = existsSync(storeFolder(app.dataDir, module));
        const state = hasStore && stores !== undefined ? await stores.state(module) : undefined;
        const entry = stores?.registry.get(module);
        const names = [...new Set([...Object.keys(pins), ...Object.keys(declared?.tables ?? {})])];

        return json(response, 200, {
            module,
            on: version !== undefined,
            tables: names.map((name) => ({
                name,
                tier: pins[name] ?? null,
                declared: Object.hasOwn(declared?.tables ?? {}, name),
            })),
            retired: declared?.retired ?? [],
            store:
                state === undefined
                    ? undefined
                    : {
                          open: entry?.open ?? false,
                          bytes: entry?.open ? await entry.usedBytes() : undefined,
                          quotaBytes: stores?.liveBinding(module)?.quotaBytes(),
                          ownerQuotaMiB: stores?.ownerQuotaMiB(module),
                          snapshots: stores?.snapshots.list(module).length ?? 0,
                      },
            // An intent that Durable has waits only for its checkpoint: it is applied, not waiting.
            waiting: (state?.pendingIntents ?? [])
                .filter((each) => ledgerEntry(state!.ledger as never, each.op) === undefined)
                .map((each) => ({ ...each, key: keyOf(each.op) })),
            setAside: (state?.quarantinedIntents ?? []).map((each) => ({
                ...each,
                key: keyOf(each.op),
            })),
        });
    }

    if (action === "changes" && extra === undefined && method === "POST") {
        const body = await readJson<{ op?: unknown; action?: unknown }>(request);

        if (
            typeof body.op !== "string" ||
            body.op.length === 0 ||
            body.op.length > 200 ||
            (body.action !== "retry" && body.action !== "discard")
        ) {
            throw new HttpError(400, 'Give the op and the action, "retry" or "discard".');
        }

        checkStoreModule(module);

        if (stores === undefined || !existsSync(storeFolder(app.dataDir, module))) {
            throw new HttpError(404, `${module} has no store.`);
        }

        const on = stores.liveBinding(module) !== undefined;
        const store = stores.registry.entry(module);

        if (on && !store.open) {
            throw new HttpError(503, `The store of ${module} is not open: try again later.`);
        }

        const { op, action: choice } = body;
        const report = await store.gate.exclusive(async () => {
            await store.openFiles();

            try {
                return await store.settleQuarantined(op, choice);
            } finally {
                if (stores.liveBinding(module) === undefined) {
                    await store.close();
                }
            }
        });

        return json(response, 200, { module, op, action: choice, key: keyOf(op), report });
    }

    throw new HttpError(404, "Not found");
}

/** The key of a `web.data` op (`job:<key>`, `tx:<key>`, with `.<n>` for its later intents); none for `withDurable`. */
function keyOf(op: string): string | undefined {
    const match = /^(?:job|tx):([^.]+)(?:\.\d+)?$/.exec(op);

    return match?.[1];
}
