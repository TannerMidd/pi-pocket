/** Private, resumable scratch space for one computed rewrite per collection and physical scope. */
import { randomUUID } from "node:crypto";
import { defineDoc, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import type { ConversationRecords } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";
import type { RecordIndex } from "./record-index.ts";
import { checkedRewrite, requireManager } from "./record-rewrite.ts";
import { BYTES, LARGE_BYTES, digest, stamp, type Audience, type SavedRows } from "./record-rows.ts";
import { large, plain, type History } from "./record-schema.ts";
import type { ManagedAccess } from "./record-stores.ts";

type Stage = {
    key: string;
    source: string;
    nonce: string;
    token: string;
    count: number;
    bytes: number;
    pages: string[];
};

const empty = (): Stage => ({
    key: "",
    source: "",
    nonce: "",
    token: "",
    count: 0,
    bytes: 0,
    pages: [],
});

function documents(module: string, reader: History) {
    const name = `${module}.${reader.name}`;
    const options = {
        version: 1,
        initial: empty,
        // Append one delta per page. Compact on reset, consumption and periodically during long runs.
        checkpointWhen: (stage: Readonly<Stage>) => stage.pages.length % 64 === 0,
    };

    return {
        app: defineDoc({ ...options, kind: `pocket.record-rewrite-app.${name}`, scope: "session" }),
        local: defineDoc({
            ...options,
            kind: `pocket.record-rewrite.${name}`,
            scope: "conversation",
            history: "latest",
            fork: "initial",
        }),
    };
}

export function stageDraft(tx: Tx, module: string, reader: History, source?: ConversationId) {
    const docs = documents(module, reader);

    return reader.scope === "app" ? tx.doc(docs.app) : tx.doc(docs.local, source!);
}

/** Unlike the ordinary public revision, this guard survives a restart with the same source and target schemas. */
export function rewriteSource(
    module: string,
    reader: History,
    data: Readonly<SavedRows>,
    source: ConversationId | undefined,
    audience: Audience,
) {
    requireManager(audience);

    return digest([
        module,
        reader.name,
        source,
        audience.actor,
        data.schema,
        data.version,
        data.revision,
        stamp(reader, reader.versions.length),
        audience.sharing?.policy,
    ]);
}

function stale(): never {
    throw new HttpError(
        409,
        "The rewrite, source or sharing changed. Check progress or restart this rewrite.",
    );
}

/** Also used for explicit abandonment. An obsolete request cannot remove a replacement's pages. */
export function clearStage(stage: Stage, token: string) {
    if (!token || stage.token !== token) {
        stale();
    }

    Object.assign(stage, empty());
}

type Rewrite = ConversationRecords["rewritePage"];
type Access = () => ManagedAccess;

/** Prepare only detached id/field copies. The computation itself must run after releasing the module fence. */
export async function planRewrite(
    module: string,
    reader: History,
    access: Access,
    page: RecordIndex["page"],
    options: Parameters<Rewrite>[1],
) {
    if (
        !plain(options) ||
        Object.keys(options).some((field) => !["limit", "key", "after", "restart"].includes(field))
    ) {
        throw new HttpError(400, "Give rewrite options.");
    }

    const { key, limit = 500, after, restart } = options;

    if (
        typeof key !== "string" ||
        !/^[a-zA-Z0-9_-]{1,64}$/.test(key) ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 1000 ||
        (after !== undefined && (typeof after !== "string" || !/^[a-f0-9]{64}$/.test(after))) ||
        (restart !== undefined && restart !== true)
    ) {
        throw new HttpError(
            400,
            "Give a migration key, 1 to 1,000 rows and an optional progress token.",
        );
    }

    const { source, snapshot, context } = access();
    const docs = documents(module, reader);
    const existing =
        reader.scope === "app"
            ? await snapshot(docs.app, context)
            : await snapshot(docs.local, source!, context);
    const previous = existing?.token ?? "";
    const { stamp: origin, version } = page.prior!;

    requireManager(access().audience);

    if (
        (after !== undefined && after !== previous) ||
        (previous && !restart && (existing?.key !== key || existing.source !== origin))
    ) {
        stale();
    }

    const total = page.rows.length;
    const offset = restart ? 0 : (existing?.count ?? 0);
    const revision = page.revision;

    if (!Number.isInteger(offset) || offset < 0 || offset > total) {
        stale();
    }

    if (!restart && previous && offset === total) {
        return {
            ready: true as const,
            result: { revision, token: previous, staged: offset, total, ready: true },
        };
    }

    const rows = page.rows
        .slice(offset, offset + limit)
        .map(({ id, fields }) => ({ id, fields: { ...fields } }));
    const ids = rows.map(({ id }) => id);

    return {
        ready: false as const,
        input: { rows, offset, version },
        ids,
        previous,
        restart,
        origin,
        revision,
        total,
        key,
    };
}

type Plan = Extract<Awaited<ReturnType<typeof planRewrite>>, { ready: false }>;

/** Validate and detach extension-owned output before re-entering the fence. */
export function encodePage(plan: Plan, output: unknown, reader: History) {
    if (!Array.isArray(output) || output.length !== plan.ids.length) {
        throw new HttpError(400, "Return one record per input row in the same order.");
    }

    const edits = checkedRewrite(output, reader);

    if (edits.some(({ replace }, i) => replace !== plan.ids[i])) {
        throw new HttpError(400, "Keep the original ids and order in the rewritten page.");
    }

    return JSON.stringify(
        Object.fromEntries(edits.map(({ replace, fields }) => [replace, fields])),
    );
}

/** Compare-and-append. Nothing here writes a row, ledger, grant, recovery point or invalidation. */
export function appendPage(
    stage: Stage,
    plan: Plan,
    encoded: string,
    source: string,
    reader: History,
) {
    if (stage.token !== plan.previous || plan.origin !== source) {
        stale();
    }

    if (plan.restart || !stage.token) {
        Object.assign(stage, empty(), { key: plan.key, source, nonce: randomUUID() });
    }

    if (stage.key !== plan.key || stage.source !== source || stage.count !== plan.input.offset) {
        stale();
    }

    stage.bytes += Buffer.byteLength(encoded);

    if (stage.bytes > (large(reader) ? LARGE_BYTES : BYTES)) {
        throw new HttpError(
            409,
            "The rewrite exceeds this collection's limit. Review or discard it.",
        );
    }

    stage.token = digest([stage.token || digest([source, stage.key, stage.nonce]), encoded]);
    stage.pages.push(encoded);
    stage.count += plan.ids.length;

    return {
        revision: plan.revision,
        token: stage.token,
        staged: stage.count,
        total: plan.total,
        ready: stage.count === plan.total,
    };
}

/** Only the ordinary atomic save consumes a complete staging generation. Its rollback retains the pages. */
export function consumeStage(
    stage: Stage,
    token: string,
    source: string,
    reader: History,
    count: number,
) {
    if (
        stage.token !== token ||
        stage.source !== source ||
        stage.count !== count ||
        !stage.pages.length
    ) {
        stale();
    }

    let seal = digest([source, stage.key, stage.nonce]);
    const edits = [];

    for (const encoded of stage.pages) {
        seal = digest([seal, encoded]);
        const fields = JSON.parse(encoded);

        if (!plain(fields)) {
            stale();
        }

        edits.push(
            ...checkedRewrite(
                Object.entries(fields).map(([id, fields]) => ({ id, fields })),
                reader,
            ),
        );
    }

    if (
        seal !== token ||
        edits.length !== count ||
        new Set(edits.map(({ replace }) => replace)).size !== count
    ) {
        stale();
    }

    clearStage(stage, token);

    return edits;
}
