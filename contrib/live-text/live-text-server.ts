/**
 * The server half of 1 shared text field that people type in at the same time. Copy it into a module's own folder and
 * call `registerLiveText` while the module loads. WIRE.md has the requests, the answers and the limits.
 *
 * It keeps the text and the 1 change that made it, without the text that change removed. So it can combine a change
 * that comes 1 revision late and is strictly apart from that change. It refuses everything else with a 409.
 */
import { createHash, randomUUID } from "node:crypto";
import { type ConversationId, defineDoc } from "@earendil-works/pi-durable";
import type { ConversationWebRequest, Web } from "pi-pocket";

export type LiveTextOptions = {
    /** `x.<module>.<name>`: a document kind for this field alone. Also the name of the field in each request. */
    docKind: string;
    /** The first part of the routes' addresses. */
    routePrefix: string;
    /** The longest text, in UTF-16 units. A lower limit than what is stored makes that text unreadable. */
    limit: number;
    scope: {
        access: "steer" | "owner";
        /**
         * Send the empty event `changed` to everyone whom the module's `web.client` lets in. Only for a module whose
         * `web.client` lets in nobody whom `access` leaves out: this file cannot see that. Off without it.
         */
        ping?: boolean;
    };
};

/** `[start, end)` was replaced by `insertLen` units. */
type Span = { start: number; end: number; insertLen: number };
type Receipt = { actorId: string; opId: string; submittedBaseRev: number; reqHash: string };
/** As it was applied to `fromRev`, not as it was sent. */
type Transition = Span & { fromRev: number; toRev: number; receipt: Receipt };
type State = { noteId: string; rev: number; text: string; last: Transition | null };
type Operation = {
    noteId: string;
    baseRev: number;
    opId: string;
    start: number;
    end: number;
    insert: string;
    mode: "edit" | "resolve";
};
type Answer = { rev: number; applied: Span } & (
    | { result: "direct" }
    | { result: "disjoint"; intervening: Span; text: string }
    | { result: "repeat"; directRepeat: boolean; text: string }
);

const PROTOCOL = 1;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const GUARDS = ["v", "source", "field", "actor"];
const OPERATION = ["noteId", "baseRev", "opId", "start", "end", "insert", "mode"];
const REFUSED = "Not applied. Read the latest text, and check whose turn it is.";
const WORDS: Record<number, string> = {
    403: "You have no access to this text now.",
    404: "There is no such text here for you.",
    409: REFUSED,
};

/** A copy of an object that has exactly these own names. So it never has `__proto__` or another name in it. */
function exactly(value: unknown, names: string[]): Record<string, unknown> | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return undefined;
    }

    const own = Reflect.ownKeys(value);

    return own.length === names.length && names.every((name) => own.includes(name))
        ? { ...value }
        : undefined;
}

const whole = (value: unknown): value is number =>
    Number.isSafeInteger(value) && (value as number) >= 0;
const isId = (value: unknown): value is string => typeof value === "string" && UUID.test(value);
const isText = (value: unknown, limit: number): value is string =>
    typeof value === "string" &&
    value.length <= limit &&
    value.isWellFormed() &&
    !value.includes("\r");

/** A place in a well-formed text that is not inside a surrogate pair. */
function isPlace(text: string, at: number): boolean {
    const unit = text.charCodeAt(at);

    return at <= text.length && !(unit >= 0xdc00 && unit <= 0xdfff);
}

const spanOf = ({ start, end, insertLen }: Span): Span => ({ start, end, insertLen });
const growth = ({ start, end, insertLen }: Span) => insertLen - (end - start);

/** A checked copy of what is stored, or undefined when this code did not write it. */
function storedState(value: unknown, limit: number): State | undefined {
    const state = exactly(value, ["noteId", "rev", "text", "last"]);

    if (state === undefined || !whole(state.rev) || !isText(state.text, limit)) {
        return undefined;
    }

    const { noteId, rev, text } = state;

    if (rev === 0) {
        return text === "" && state.last === null && (noteId === "" || isId(noteId))
            ? { noteId, rev, text, last: null }
            : undefined;
    }

    const last = exactly(state.last, ["fromRev", "toRev", "start", "end", "insertLen", "receipt"]);
    const receipt = exactly(last?.receipt, ["actorId", "opId", "submittedBaseRev", "reqHash"]);

    if (!isId(noteId) || last === undefined || receipt === undefined) {
        return undefined;
    }

    const { start, end, insertLen } = last;

    if (!whole(start) || !whole(end) || !whole(insertLen) || start > end) {
        return undefined;
    }

    const span = { start, end, insertLen };
    const before = text.length - growth(span);
    const sound =
        last.toRev === rev &&
        last.fromRev === rev - 1 &&
        end <= before &&
        before <= limit &&
        isPlace(text, start) &&
        isPlace(text, start + insertLen) &&
        typeof receipt.actorId === "string" &&
        receipt.actorId !== "" &&
        isId(receipt.opId) &&
        whole(receipt.submittedBaseRev) &&
        (receipt.submittedBaseRev === rev - 1 || receipt.submittedBaseRev === rev - 2) &&
        typeof receipt.reqHash === "string" &&
        /^[0-9a-f]{64}$/.test(receipt.reqHash);

    return sound
        ? {
              noteId,
              rev,
              text,
              last: { ...span, fromRev: rev - 1, toRev: rev, receipt: receipt as Receipt },
          }
        : undefined;
}

function operationOf(body: Record<string, unknown>, limit: number): Operation | undefined {
    const { noteId, baseRev, opId, start, end, insert, mode } = body;

    return isId(noteId) &&
        whole(baseRev) &&
        isId(opId) &&
        whole(start) &&
        whole(end) &&
        start <= end &&
        isText(insert, limit) &&
        (mode === "edit" || mode === "resolve")
        ? { noteId, baseRev, opId, start, end, insert, mode }
        : undefined;
}

/** What the change does to this state, or undefined when it may not. `next` is absent for a repeat. */
function change(
    { rev, text, last, noteId }: State,
    actorId: string,
    op: Operation,
    limit: number,
): { answer: Answer; next?: State } | undefined {
    if (op.noteId !== noteId) {
        return undefined;
    }

    const { baseRev, opId, insert, mode } = op;
    const reqHash = createHash("sha256")
        .update(JSON.stringify([op.start, op.end, insert, mode]))
        .digest("hex");

    if (last?.receipt.opId === opId) {
        const { receipt } = last;

        return receipt.actorId === actorId &&
            receipt.submittedBaseRev === baseRev &&
            receipt.reqHash === reqHash
            ? {
                  answer: {
                      rev,
                      result: "repeat",
                      applied: spanOf(last),
                      directRepeat: last.fromRev === baseRev,
                      text,
                  },
              }
            : undefined;
    }

    let { start, end } = op;
    let intervening: Span | undefined;

    if (baseRev !== rev) {
        if (mode !== "edit" || baseRev !== rev - 1 || last === null) {
            return undefined;
        }

        intervening = spanOf(last);

        if (end > text.length - growth(last)) {
            return undefined;
        }

        // Strictly before stays, strictly after moves. Touching counts as overlap: the order is not known then.
        if (start > last.end) {
            start += growth(last);
            end += growth(last);
        } else if (end >= last.start) {
            return undefined;
        }
    }

    const after = text.slice(0, start) + insert + text.slice(end);

    if (
        !isPlace(text, start) ||
        !isPlace(text, end) ||
        text.slice(start, end) === insert ||
        !isText(after, limit) ||
        !whole(rev + 1)
    ) {
        return undefined;
    }

    const applied = { start, end, insertLen: insert.length };
    const next: State = {
        noteId,
        rev: rev + 1,
        text: after,
        last: {
            ...applied,
            fromRev: rev,
            toRev: rev + 1,
            receipt: { actorId, opId, submittedBaseRev: baseRev, reqHash },
        },
    };

    return {
        next,
        answer:
            intervening === undefined
                ? { rev: rev + 1, result: "direct", applied }
                : { rev: rev + 1, result: "disjoint", intervening, applied, text: after },
    };
}

export function registerLiveText(
    web: Web,
    { docKind, routePrefix, limit, scope: { access, ping } }: LiveTextOptions,
): void {
    const [x, module, name = "", ...more] = docKind.split(".");

    if (
        x !== "x" ||
        module !== web.module ||
        !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name) ||
        more.length > 0 ||
        !/^[a-z0-9-]{1,64}$/.test(routePrefix) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        (access !== "steer" && access !== "owner") ||
        (ping !== undefined && typeof ping !== "boolean")
    ) {
        throw new TypeError("registerLiveText: see WIRE.md for its options");
    }

    const Note = defineDoc<State>({
        kind: docKind,
        version: 1,
        scope: "conversation",
        history: "latest",
        fork: "initial",
        // A complete base each time: Pi Durable then drops the changes before it, which hold text that was removed.
        checkpointWhen: () => true,
        initial: () => ({ noteId: "", rev: 0, text: "", last: null }),
    });
    const options = { conversation: "source", access } as const;
    const refused = () => web.error(409, REFUSED);

    /** Who and what the page thinks this is, before anything is read. The host has already checked who it really is. */
    const open = (request: ConversationWebRequest, guards: unknown): ConversationId => {
        const { id } = request.conversation;
        const { v, source, field, actor } = guards as Record<string, unknown>;

        if (!request.sessions().some((session) => session.id === Number(id))) {
            throw web.error(404, "");
        }

        if (
            v !== PROTOCOL ||
            source !== Number(id) ||
            field !== docKind ||
            actor !== request.user.id
        ) {
            throw refused();
        }

        return id;
    };

    /** An error's own words can quote what is stored. Only its status, or its class, leaves this file. */
    const quietly =
        (answer: (request: ConversationWebRequest) => Promise<object>) =>
        async (request: ConversationWebRequest) => {
            try {
                return await answer(request);
            } catch (error) {
                const status = (error as { status?: unknown } | null)?.status;

                if (typeof status === "number" && Object.hasOwn(WORDS, status)) {
                    throw web.error(status, WORDS[status]!);
                }

                const kind = error instanceof Error ? error.constructor.name : typeof error;

                throw web.error(500, `Live text could not answer (${kind}).`);
            }
        };

    const changed = () => {
        if (ping) {
            web.send("changed", {});
        }
    };

    web.conversationRoute(
        "GET",
        `${routePrefix}/:source`,
        quietly(async (request) => {
            const query = Object.fromEntries(request.query);
            const known = "noteId" in query;
            const names = [...GUARDS, "mount", ...(known ? ["noteId"] : [])];

            if (
                request.query.size !== names.length ||
                exactly(query, names) === undefined ||
                !isId(query.mount) ||
                String(Number(query.source)) !== query.source
            ) {
                throw refused();
            }

            const id = open(request, {
                ...query,
                v: query.v === String(PROTOCOL) ? PROTOCOL : undefined,
                source: Number(query.source),
            });
            const doc = await request.snapshot(Note, id, request.context);
            const state = storedState(doc ?? Note.definition.initial(), limit);

            if (state === undefined || (known && query.noteId !== state.noteId)) {
                throw refused();
            }

            const { noteId, rev, text, last } = state;

            return {
                mount: query.mount,
                noteId: noteId || null,
                rev,
                text,
                last: last && { fromRev: last.fromRev, toRev: last.toRev, ...spanOf(last) },
            };
        }),
        options,
    );

    web.conversationRoute(
        "POST",
        `${routePrefix}/create/:source`,
        quietly(async (request) => {
            if (exactly(request.body, GUARDS) === undefined) {
                throw refused();
            }

            const id = open(request, request.body);
            const { noteId, created } = await request.commit(async (tx) => {
                const doc = await tx.doc(Note, id);
                const state = storedState(doc, limit);

                if (state === undefined) {
                    throw refused();
                }

                const created = state.noteId === "";

                if (created) {
                    state.noteId = randomUUID();
                    doc.noteId = state.noteId;
                }

                return { noteId: state.noteId, created };
            });

            if (created) {
                changed();
            }

            return { noteId };
        }),
        options,
    );

    web.conversationRoute(
        "POST",
        `${routePrefix}/:source`,
        quietly(async (request) => {
            const body = exactly(request.body, [...GUARDS, "mount", ...OPERATION]);

            if (body === undefined || !isId(body.mount)) {
                throw refused();
            }

            const id = open(request, body);
            const op = operationOf(body, limit);

            if (op === undefined) {
                throw refused();
            }

            // The host checks access and the turn at the start and at the end of this transaction. A throw undoes all.
            const answer = await request.commit(async (tx) => {
                const doc = await tx.doc(Note, id);
                const state = storedState(doc, limit);
                const done = state && change(state, request.user.id, op, limit);

                if (done === undefined) {
                    throw refused();
                }

                if (done.next !== undefined) {
                    doc.text = done.next.text;
                    doc.rev = done.next.rev;
                    doc.last = done.next.last;
                }

                return done.answer;
            });

            if (answer.result !== "repeat") {
                changed();
            }

            return { mount: body.mount, ...answer };
        }),
        options,
    );
}
