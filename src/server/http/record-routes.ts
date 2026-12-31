/** The host's record sharing sheet and live subscriptions. No module registers a route for either. */
import type { ConversationId } from "@earendil-works/pi-durable";
import { HttpError } from "../errors.ts";
import { ExtensionRequest } from "../extension-request.ts";
import type { WebRequest } from "../host.ts";
import { recoverRecords } from "../record-recovery.ts";
import { rowId } from "../record-rows.ts";
import { exact, plain, SIZE } from "../record-schema.ts";
import { MAX_RECORD_WATCHES, type RecordWatchSpec } from "../record-watch.ts";
import { type ApiRequest, json, readJson } from "./io.ts";

const MODULE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const CAPABILITY_NAME = /^cap:[a-z][a-z0-9-]{0,63}$/;

function conversation(value: unknown): ConversationId | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
        throw new HttpError(400, "Bad conversationId.");
    }

    return value as unknown as ConversationId;
}

function parseWatch(entry: unknown): RecordWatchSpec {
    if (!plain(entry)) {
        throw new HttpError(400, "Each watch must be an object.");
    }

    const { consumer, module, collection, conversationId } = entry;

    if (
        typeof consumer !== "string" ||
        !MODULE_NAME.test(consumer) ||
        typeof module !== "string" ||
        (!MODULE_NAME.test(module) && !CAPABILITY_NAME.test(module)) ||
        typeof collection !== "string" ||
        collection.length > SIZE ||
        !/^[A-Za-z][a-zA-Z0-9_-]*$/.test(collection)
    ) {
        throw new HttpError(400, "Invalid record watch.");
    }

    const source = conversation(conversationId);

    return {
        consumer,
        module,
        collection,
        ...(source === undefined ? {} : { conversationId: Number(source) }),
    };
}

/** `parts` is the path after `/api/extension-records/`. */
export async function extensionRecordRoutes(
    { app, request, response, url, user }: ApiRequest,
    parts: string[],
): Promise<void> {
    if (request.headers["x-pocket"] !== "1") {
        throw new HttpError(403, "Missing X-Pocket header");
    }

    const { method } = request;

    if (parts.length === 1 && parts[0] === "watch" && method === "POST") {
        const { connection, seq, watches } = await readJson<Record<string, unknown>>(request);

        if (
            typeof connection !== "string" ||
            !connection ||
            typeof seq !== "number" ||
            !Number.isSafeInteger(seq) ||
            seq < 0 ||
            !Array.isArray(watches) ||
            watches.length > MAX_RECORD_WATCHES
        ) {
            throw new HttpError(
                400,
                `Expected connection, seq and up to ${MAX_RECORD_WATCHES} watches.`,
            );
        }

        app.recordWatch.set(user, connection, seq, watches.map(parseWatch));

        return json(response, 200, { ok: true });
    }

    const [module, collection, rows, row, action] = parts;

    if (parts.length === 2 && collection === "recovery" && method === "POST") {
        if (user.role !== "owner" || user.sessions !== undefined) {
            throw new HttpError(403, "Only the owner can recover records.");
        }

        const body = await readJson<Record<string, unknown>>(request);

        if (
            !module ||
            !MODULE_NAME.test(module) ||
            !plain(body) ||
            Object.keys(body).some((key) => key !== "conversationId" && key !== "confirm") ||
            (body.confirm !== undefined &&
                (typeof body.confirm !== "string" || !/^[a-f0-9]{64}$/.test(body.confirm)))
        ) {
            throw new HttpError(
                400,
                "Give the recovery scope and, to restore it, its confirmation.",
            );
        }

        const source = conversation(body.conversationId);
        const scope = new ExtensionRequest(app, user.id, "owner", source);

        response.once("close", scope.close);

        try {
            return json(
                response,
                200,
                await recoverRecords(app, scope, module, source, body.confirm),
            );
        } finally {
            scope.close();
        }
    }

    if (
        parts.length !== 5 ||
        !module ||
        !collection ||
        rows !== "rows" ||
        action !== "share" ||
        (method !== "GET" && method !== "POST")
    ) {
        throw new HttpError(404, "Unknown route");
    }

    if (user.role !== "owner" || user.sessions !== undefined) {
        throw new HttpError(403, "Only the owner can manage record sharing.");
    }

    const entry = app.webs.recordHandle(module, collection);

    if (!entry?.part.client || !entry.binding.reader.grants || !rowId(row)) {
        throw new HttpError(404, "No such shareable record.");
    }

    const { part, binding, handle } = entry;

    if (app.webs.outdated(part, request.headers["x-pocket-module-load"])) {
        throw new HttpError(409, "This extension changed. Reopen the sharing sheet.");
    }

    const body = method === "POST" ? await readJson<Record<string, unknown>>(request) : undefined;
    const query = url.searchParams.get("conversationId");

    if (query !== null && (body || !/^[1-9]\d*$/.test(query))) {
        throw new HttpError(400, "Bad conversationId.");
    }

    const source = conversation(query === null ? body?.conversationId : Number(query));

    if ((binding.reader.scope === "app") !== (source === undefined)) {
        throw new HttpError(400, "Give a conversationId only for a conversation collection.");
    }

    const scope = new ExtensionRequest(app, user.id, "owner", source);

    response.once("close", scope.close);

    try {
        if (response.destroyed || request.aborted) {
            return;
        }

        // Use the real handle and the same live request checks as an owner route of the declaring
        // module. ExtensionRequest.commit rechecks steering and the turn inside the transaction.
        const input: WebRequest = {
            method,
            params: {},
            query: url.searchParams,
            body: {},
            user: scope.current(),
            signal: scope.signal,
            context: scope.context,
            snapshot: scope.snapshot,
            commit: scope.commit,
            createSession: (options) => scope.createSession(options),
            sessions: () => [],
        };

        app.webs.bindRequest(input, part, "owner", () => scope.current(), source);
        let page;

        if (body) {
            const { revision, user: target, access } = body;

            if (
                !exact(body, [
                    "revision",
                    "user",
                    "access",
                    ...(source === undefined ? [] : ["conversationId"]),
                ]) ||
                typeof revision !== "string" ||
                !revision ||
                typeof target !== "string" ||
                (access !== "read" && access !== "edit" && access !== null)
            ) {
                throw new HttpError(400, "Give a revision, user id and read, edit or null access.");
            }

            page = await handle.save(input, revision, [{ grant: row, user: target, access }]);
        } else {
            page = await handle.read(input);
        }

        const found = page.rows.find((item) => item.id === row);

        if (!found?.grants) {
            throw new HttpError(404, "No such record.");
        }

        return json(response, 200, {
            revision: page.revision,
            grants: found.grants,
            recipients: await handle.recipients(input),
        });
    } finally {
        scope.close();
    }
}
