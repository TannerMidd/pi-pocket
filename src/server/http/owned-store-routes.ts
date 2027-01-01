/**
 * Owner-only routes of owned stores (Tier B), `/api/extension-stores/*`. `http/api.ts` sends requests here only while
 * the `ownedStores` depth flag is on. No module code runs for any of them.
 *
 * - `GET /` the modules with a store; `GET /<module>` its state and snapshots.
 * - `GET /<module>/export?format=sqlite` a copy of the store file, made off the server's thread.
 * - `POST /<module>/snapshot` a snapshot now: the owner's, which retention keeps.
 * - `POST /<module>/recover` `{ snapshotId }` previews a restore (with `confirm`); `{ snapshotId, confirm }` restores.
 * - `POST /<module>/quarantined` `{ op, action: "retry" | "discard" }` tries a quarantined intent again, with the
 *   4-case rule (never twice), or drops it. `discard` also drops an intent that waits and holds the ops after it
 *   (one that Durable has already finishes instead). `GET /<module>` lists both (`quarantined`, `waiting`).
 * - `PATCH /<module>/quota` `{ quotaMiB }` (`null`: the module's own) sets the owner's quota.
 * - `DELETE /<module>/data` removes the store and its snapshots, only while the module is off.
 */
import { randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../errors.ts";
import {
    checkStoreModule,
    snapshotsFolder,
    storeFolder,
    storesFolder,
} from "../owned-store-paths.ts";
import type { OwnedStores } from "../owned-store-web.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const SNAPSHOT_ID = /^snap_[0-9a-f-]{36}$/;
const CONFIRM = /^[a-f0-9]{64}$/;

/** The modules that have a store folder. */
function storedModules(dataDir: string): string[] {
    try {
        return readdirSync(storesFolder(dataDir), { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
            .map((entry) => entry.name)
            .sort();
    } catch {
        return [];
    }
}

/** `parts`: the path after `/api/extension-stores/`. */
export async function ownedStoreRoutes(
    route: ApiRequest,
    parts: string[],
    stores: OwnedStores,
): Promise<void> {
    const { app, request, response, url, user } = route;
    const method = request.method ?? "GET";

    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can manage extension stores.");
    }

    const [module, action, extra] = parts;

    if (module === undefined || module === "") {
        if (method !== "GET") {
            throw new HttpError(405, "Use GET.");
        }

        return json(response, 200, {
            stores: storedModules(app.dataDir).map((name) => ({
                module: name,
                open: stores.registry.get(name)?.open ?? false,
                on: stores.liveBinding(name) !== undefined,
            })),
        });
    }

    checkStoreModule(module);

    if (extra !== undefined) {
        throw new HttpError(404, "Not found");
    }

    const entry = stores.registry.get(module);

    if (action === undefined && method === "GET") {
        const binding = stores.liveBinding(module);
        const open = entry?.open ?? false;
        const state = await stores.state(module);

        return json(response, 200, {
            module,
            on: binding !== undefined,
            open,
            purpose: binding?.spec.purpose,
            durableIntents: binding?.spec.durableIntents ?? false,
            quotaBytes: binding?.quotaBytes(),
            ownerQuotaMiB: stores.ownerQuotaMiB(module),
            bytes: open ? await entry!.usedBytes() : undefined,
            lastSeq: open ? entry!.lastSeq : undefined,
            tables: open ? entry!.tableVersions() : undefined,
            blocked: entry?.blocked,
            lastReconcile: entry?.lastReconcile,
            quarantined: state.quarantinedIntents,
            waiting: state.pendingIntents,
            snapshots: stores.snapshots
                .list(module)
                .map(({ seal: _seal, ...manifest }) => manifest),
        });
    }

    if (action === "export" && method === "GET") {
        const format = url.searchParams.get("format") ?? "sqlite";

        if (format !== "sqlite") {
            throw new HttpError(501, "Only format=sqlite is available yet.");
        }

        const folder = snapshotsFolder(app.dataDir, module);
        const file = join(folder, `.export-${randomUUID()}.sqlite`);

        if (!existsSync(storeFolder(app.dataDir, module))) {
            throw new HttpError(404, `${module} has no store.`);
        }

        mkdirSync(folder, { recursive: true, mode: 0o700 });

        try {
            if (entry?.open) {
                await stores.snapshots.copy(entry, file);
            } else {
                await stores.snapshots.copyFile(module, file);
            }
        } catch (error) {
            rmSync(file, { force: true });

            throw error;
        }

        response.writeHead(200, {
            "content-type": "application/vnd.sqlite3",
            "content-length": String(statSync(file).size),
            "content-disposition": `attachment; filename="${module}-store.sqlite"`,
            "cache-control": "no-store",
        });

        const stream = createReadStream(file);
        const remove = () => rmSync(file, { force: true });

        stream.once("close", remove);
        response.once("close", () => stream.destroy());
        stream.pipe(response);

        return;
    }

    if (action === "snapshot" && method === "POST") {
        if (entry === undefined || !entry.open) {
            throw new HttpError(
                409,
                `The store of ${module} is not open: turn ${module} on first.`,
            );
        }

        const { manifest } = await stores.snapshots.take(entry, { owner: true });
        const { seal: _seal, ...shown } = manifest;

        return json(response, 200, shown);
    }

    if (action === "recover" && method === "POST") {
        const body = await readJson<{ snapshotId?: unknown; confirm?: unknown }>(request);

        if (
            typeof body.snapshotId !== "string" ||
            !SNAPSHOT_ID.test(body.snapshotId) ||
            (body.confirm !== undefined &&
                (typeof body.confirm !== "string" || !CONFIRM.test(body.confirm)))
        ) {
            throw new HttpError(400, "Give the snapshot id and, to restore it, its confirmation.");
        }

        if (body.confirm === undefined) {
            return json(response, 200, await stores.recovery.preview(module, body.snapshotId));
        }

        const result = await stores.recovery.restore(module, body.snapshotId, body.confirm);
        const restored = stores.registry.entry(module);

        // With its module off, the store does not stay open: the owner can export or delete it.
        if (stores.liveBinding(module) === undefined) {
            await restored.gate.exclusive(() => restored.close());
        }

        return json(response, 200, result);
    }

    if (action === "quarantined" && method === "POST") {
        const body = await readJson<{ op?: unknown; action?: unknown }>(request);

        if (
            typeof body.op !== "string" ||
            body.op.length === 0 ||
            body.op.length > 200 ||
            (body.action !== "retry" && body.action !== "discard")
        ) {
            throw new HttpError(400, 'Give the op and the action, "retry" or "discard".');
        }

        if (!existsSync(storeFolder(app.dataDir, module))) {
            throw new HttpError(404, `${module} has no store.`);
        }

        const on = stores.liveBinding(module) !== undefined;
        const store = stores.registry.entry(module);

        // A store that its module serves opens through the module's calls, with its tables: not here.
        if (on && !store.open) {
            throw new HttpError(503, `The store of ${module} is not open: try again later.`);
        }

        const { op, action: choice } = body;
        const report = await store.gate.exclusive(async () => {
            await store.openFiles();

            try {
                return await store.settleQuarantined(op, choice);
            } finally {
                // With its module off, the store does not stay open: the owner can export or delete it.
                if (stores.liveBinding(module) === undefined) {
                    await store.close();
                }
            }
        });

        return json(response, 200, { module, op, action: choice, report });
    }

    if (action === "quota" && method === "PATCH") {
        const body = await readJson<{ quotaMiB?: unknown }>(request);

        if (body.quotaMiB !== null && typeof body.quotaMiB !== "number") {
            throw new HttpError(400, "Give quotaMiB, or null for the module's own.");
        }

        await stores.setOwnerQuota(module, body.quotaMiB ?? undefined);

        return json(response, 200, { module, ownerQuotaMiB: stores.ownerQuotaMiB(module) });
    }

    if (action === "data" && method === "DELETE") {
        if (stores.liveBinding(module) !== undefined || entry?.open) {
            throw new HttpError(409, `Turn ${module} off before you delete its store.`);
        }

        rmSync(storeFolder(app.dataDir, module), { recursive: true, force: true });

        return json(response, 200, { module, deleted: true });
    }

    throw new HttpError(404, "Not found");
}
