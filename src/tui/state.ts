/**
 * What pocket-tui knows of the session it shows, built from the server's `view` events as `web/view-merge.js` builds
 * the web app's, and what it shows of it: the transcript as rows, and the program status for the terminal. Pure: no
 * I/O, so the tests run it with made-up events.
 */
import type { AskForm } from "../server/host.ts";
import type { ClientBlock, ClientEntry, ClientLive, ClientToolSlot } from "../server/projection.ts";
import type { StatusReport } from "./rex.ts";

/** A call waiting for a person: an approval, or an ask's card (`form`). */
export interface Approval {
    id: string;
    callId?: string;
    tool: string;
    subject: string;
    reason: string;
    requestedBy?: string;
    ownerOnly?: boolean;
    form?: AskForm;
}

/** A message waiting in the queue. */
export interface Queued {
    id: number;
    text?: string;
    mode?: string;
}

/** A live message as a view of protocol 3 sends it: whole, or what changed (`LiveMessageDelta` in `projection.ts`). */
type LiveUpdate = Omit<ClientLive, "generation"> & {
    generation?: Omit<NonNullable<ClientLive["generation"]>, "message"> & {
        message?:
            | { blocks: ClientBlock[] }
            | {
                  keep: number;
                  blocks: (
                      ClientBlock | { type: "text" | "thinking"; from: number; text: string }
                  )[];
              };
    };
};

/** A `view` event, as much of it as pocket-tui reads. */
export interface ViewEvent {
    full: boolean;
    conversation: { id: number; title: string; cwd: string; kind?: string };
    entries: ClientEntry[];
    order?: number[];
    orderFrom?: number;
    live: LiveUpdate;
    approvals: Approval[];
    viewers?: string[];
    inbox?: Queued[];
    surfaces?: Record<string, { id: string; title?: string; callId?: string; status?: string }>;
    surfacesGone?: string[];
}

/** The session pocket-tui shows. */
export interface SessionView {
    id: number;
    title: string;
    cwd: string;
    entries: Map<number, ClientEntry>;
    order: number[];
    live: ClientLive;
    approvals: Approval[];
    viewers: string[];
    inbox: Queued[];
    surfaces: Record<string, { id: string; title?: string; callId?: string; status?: string }>;
}

/**
 * The live message after `update`, given the blocks the client has: the update whole, or what changed put after the
 * blocks kept. Null when the update does not fit what the client has: it must connect again for a whole view.
 */
export function mergeLiveMessage(
    had: { blocks: ClientBlock[] } | undefined,
    update: NonNullable<NonNullable<LiveUpdate["generation"]>["message"]> | undefined,
): { blocks: ClientBlock[] } | undefined | null {
    if (update === undefined || !("keep" in update)) {
        return update;
    }

    const blocks = had?.blocks ?? [];
    const [first, ...rest] = update.blocks;

    if (update.keep > blocks.length) {
        return null;
    }

    if (first !== undefined && "from" in first) {
        const base = blocks[update.keep];

        if (base === undefined || base.type !== first.type || base.text.length !== first.from) {
            return null;
        }

        return {
            blocks: [
                ...blocks.slice(0, update.keep),
                { ...base, text: base.text + first.text } as ClientBlock,
                ...(rest as ClientBlock[]),
            ],
        };
    }

    return { blocks: [...blocks.slice(0, update.keep), ...(update.blocks as ClientBlock[])] };
}

/**
 * The session after a `view` event: a full view starts afresh, an update adds its entries and keeps what it leaves out.
 * Null when the live message does not fit (connect again).
 */
export function applyView(current: SessionView | undefined, data: ViewEvent): SessionView | null {
    const same = current !== undefined && current.id === data.conversation.id;
    const base = data.full || !same ? undefined : current;
    const entries = new Map(base?.entries ?? []);

    for (const entry of data.entries) {
        entries.set(entry.id, entry);
    }

    let order = base?.order ?? [];

    if (data.order !== undefined) {
        order =
            data.orderFrom === undefined
                ? data.order
                : (current?.order ?? []).slice(0, data.orderFrom).concat(data.order);

        const keep = new Set(order);

        for (const id of entries.keys()) {
            if (!keep.has(id)) {
                entries.delete(id);
            }
        }
    }

    const message = mergeLiveMessage(base?.live.generation?.message, data.live.generation?.message);

    if (message === null) {
        return null;
    }

    const live: ClientLive = {
        ...data.live,
        ...(data.live.generation === undefined
            ? {}
            : {
                  generation: {
                      ...data.live.generation,
                      ...(message === undefined ? { message: undefined } : { message }),
                  },
              }),
    } as ClientLive;
    const surfaces = { ...(base?.surfaces ?? {}), ...(data.surfaces ?? {}) };

    for (const gone of data.surfacesGone ?? []) {
        delete surfaces[gone];
    }

    return {
        id: data.conversation.id,
        title: data.conversation.title,
        cwd: data.conversation.cwd,
        entries,
        order,
        live,
        approvals: data.approvals ?? [],
        viewers: data.viewers ?? base?.viewers ?? [],
        inbox: data.inbox ?? base?.inbox ?? [],
        surfaces,
    };
}

// ─── The transcript as rows ──────────────────────────────────────────────────────────────────────────────────────────

/** A tool call's state, as one word on its line. */
export type CallState =
    "pending" | "running" | "approval" | "question" | "done" | "failed" | "stopped";

/** One thing the transcript shows. */
export type Row =
    | { kind: "user"; key: string; text: string; from?: string; extra?: string }
    | { kind: "assistant"; key: string; text: string; live: boolean }
    | { kind: "thinking"; key: string; live: boolean }
    | { kind: "call"; key: string; name: string; summary: string; state: CallState; link?: string }
    | { kind: "note"; key: string; text: string }
    | { kind: "error"; key: string; text: string };

/**
 * Tools whose result is something to look at that a terminal cannot show: their line links to the session in the web
 * app.
 */
export const WEB_ONLY_TOOLS = new Set([
    "artifact",
    "design_preview",
    "design_export",
    "design_system",
    "browser",
    "ui",
    "change_atlas_publish",
]);

/** The address of a session in the web app. */
export function sessionLink(base: string, id: number): string {
    return `${base.replace(/\/+$/, "")}/s/${id}`;
}

/** The arguments of a call as a few words: what it runs, reads, or writes. */
export function callSummary(name: string, args: Record<string, unknown>): string {
    const pick = (...keys: string[]) => {
        for (const key of keys) {
            const value = args[key];

            if (typeof value === "string" && value.trim() !== "") {
                return value;
            }
        }

        return undefined;
    };

    // The ask tool's first question.
    const questions = args.questions;

    if (Array.isArray(questions) && typeof questions[0]?.question === "string") {
        return String(questions[0].question).replace(/\s+/g, " ").trim();
    }

    const text =
        pick("command", "path", "file", "url", "title", "action", "query", "pattern", "name") ??
        Object.values(args).find((value): value is string => typeof value === "string") ??
        "";

    return text.replace(/\s+/g, " ").trim() || (name === "ui" ? "a card" : "");
}

const textOf = (blocks: readonly ClientBlock[]) =>
    blocks
        .filter((block): block is Extract<ClientBlock, { type: "text" }> => block.type === "text")
        .map((block) => block.text)
        .join("");

/** The state of a call that has no result yet, from the live run and the calls waiting for a person. */
function openCallState(
    callId: string,
    slots: Map<string, ClientToolSlot>,
    waiting: Map<string, Approval>,
    busy: boolean,
): CallState {
    const approval = waiting.get(callId);

    if (approval !== undefined) {
        return approval.form === undefined ? "approval" : "question";
    }

    const slot = slots.get(callId);

    if (slot !== undefined) {
        return slot.status === "pending" ? "pending" : slot.status === "done" ? "done" : "running";
    }

    return busy ? "pending" : "stopped";
}

/** The rows of `blocks`, an answer of Pi's, given the results that came for its calls. */
function blockRows(
    key: string,
    blocks: readonly ClientBlock[],
    live: boolean,
    context: {
        results: Map<string, Extract<ClientEntry, { kind: "toolResult" }>>;
        slots: Map<string, ClientToolSlot>;
        waiting: Map<string, Approval>;
        busy: boolean;
        link: string;
    },
): Row[] {
    const rows: Row[] = [];
    let text = "";
    let part = 0;

    const flush = () => {
        if (text.trim() !== "") {
            rows.push({ kind: "assistant", key: `${key}:${part++}`, text, live });
        }

        text = "";
    };

    for (const [at, block] of blocks.entries()) {
        if (block.type === "text") {
            text += block.text;
            continue;
        }

        flush();

        if (block.type === "thinking") {
            // Only a thought still being written shows: a line that says Pi thinks.
            if (live && at === blocks.length - 1) {
                rows.push({ kind: "thinking", key: `${key}:t${at}`, live });
            }

            continue;
        }

        const result = context.results.get(block.id);
        const state: CallState =
            result === undefined
                ? openCallState(block.id, context.slots, context.waiting, context.busy)
                : result.isError
                  ? "failed"
                  : "done";
        const images = (result?.images ?? 0) > 0;

        rows.push({
            kind: "call",
            key: `${key}:c:${block.id}`,
            name: block.name,
            summary: callSummary(block.name, block.args),
            state,
            ...(WEB_ONLY_TOOLS.has(block.name) || images ? { link: context.link } : {}),
        });
    }

    flush();

    return rows;
}

/** The transcript of `view` as rows, oldest first, with the message Pi is writing now last. `base`: the web app's address. */
export function transcript(view: SessionView, base: string): Row[] {
    const results = new Map<string, Extract<ClientEntry, { kind: "toolResult" }>>();

    for (const entry of view.entries.values()) {
        if (entry.kind === "toolResult") {
            results.set(entry.callId, entry);
        }
    }

    const context = {
        results,
        slots: new Map((view.live.tools ?? []).map((slot) => [slot.callId, slot])),
        waiting: new Map(
            view.approvals.flatMap((each) =>
                each.callId === undefined ? [] : [[each.callId, each] as const],
            ),
        ),
        busy: view.live.busy,
        link: sessionLink(base, view.id),
    };
    const rows: Row[] = [];

    for (const id of view.order) {
        const entry = view.entries.get(id);

        if (entry === undefined) {
            continue;
        }

        const key = String(id);

        switch (entry.kind) {
            case "user": {
                const extra = [
                    entry.images > 0
                        ? `${entry.images} image${entry.images === 1 ? "" : "s"} (open in the web app: ${context.link})`
                        : "",
                    (entry.files ?? []).length > 0 ? `files: ${entry.files!.join(", ")}` : "",
                ]
                    .filter(Boolean)
                    .join(" · ");

                rows.push({
                    kind: "user",
                    key,
                    text: entry.text,
                    ...(entry.from === undefined ? {} : { from: entry.from }),
                    ...(extra === "" ? {} : { extra }),
                });
                break;
            }

            case "assistant":
                rows.push(...blockRows(key, entry.blocks, false, context));

                if (entry.stopReason === "error" || entry.error !== undefined) {
                    rows.push({
                        kind: "error",
                        key: `${key}:e`,
                        text: entry.error ?? "The model request failed.",
                    });
                } else if (entry.stopReason === "aborted") {
                    rows.push({ kind: "note", key: `${key}:a`, text: "Stopped." });
                }

                break;

            case "compaction":
                rows.push({ kind: "note", key, text: "The context was compacted." });
                break;

            case "reset":
                rows.push({ kind: "note", key, text: "A new context started." });
                break;

            case "shell":
                rows.push({
                    kind: "note",
                    key,
                    text: `$ ${entry.command}${entry.code === undefined ? ` (${entry.status})` : entry.code === 0 ? "" : ` (exit ${entry.code})`}`,
                });
                break;

            case "command":
                rows.push({ kind: "note", key, text: `/${entry.command}` });
                break;

            case "note":
                rows.push({ kind: "note", key, text: `${entry.name}: ${entry.text}` });
                break;

            case "turnNote":
                rows.push({ kind: "note", key, text: entry.text });
                break;

            case "fromPi":
                rows.push({ kind: "note", key, text: `From Pi: ${entry.title}` });
                break;

            default:
                break;
        }
    }

    const message = view.live.generation?.message;

    if (message !== undefined) {
        rows.push(...blockRows("live", message.blocks, true, context));
    }

    const retry = view.live.generation?.retry;

    if (retry !== undefined) {
        rows.push({ kind: "error", key: "live:retry", text: `Retrying: ${retry.error}` });
    }

    if (view.live.limit !== undefined) {
        rows.push({
            kind: "note",
            key: "live:limit",
            text: `Waiting for ${view.live.limit.provider}'s limit: ${view.live.limit.reason}`,
        });
    }

    return rows;
}

// ─── The program status ──────────────────────────────────────────────────────────────────────────────────────────────

/** The newest answer of Pi's in `view`, if any. */
function lastAnswer(view: SessionView): Extract<ClientEntry, { kind: "assistant" }> | undefined {
    for (let at = view.order.length - 1; at >= 0; at--) {
        const entry = view.entries.get(view.order[at]!);

        if (entry?.kind === "assistant") {
            return entry;
        }

        if (entry?.kind === "user") {
            return undefined;
        }
    }

    return undefined;
}

const firstLine = (text: string) =>
    text
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line !== "") ?? "";

/** The id of the newest entry in `view`, or 0. */
const newestId = (view: SessionView) => view.order.at(-1) ?? 0;

/** How a run that ended with `answer` ended: done, error, or nothing to say (the person stopped it). */
function outcome(
    answer: Extract<ClientEntry, { kind: "assistant" }>,
    title: string,
): StatusReport | undefined {
    if (answer.stopReason === "aborted") {
        return undefined;
    }

    if (answer.stopReason === "error" || answer.error !== undefined) {
        return { state: "error", msg: answer.error ?? "The model request failed." };
    }

    const said = firstLine(textOf(answer.blocks));

    return { state: "done", msg: said === "" ? `Pi finished: ${title}` : said };
}

/** What waits for a person, as the status says it. */
function blockedBy(approval: Approval): StatusReport {
    if (approval.form !== undefined) {
        const question = approval.form.fields[0]?.label ?? approval.form.text ?? "";

        return {
            state: "blocked",
            kind: "question",
            msg: question === "" ? approval.form.title : `${approval.form.title}: ${question}`,
        };
    }

    return {
        state: "blocked",
        kind: "permission",
        msg: `Allow ${approval.tool}: ${approval.subject}`,
    };
}

/**
 * The status of the session pocket-tui shows, for OSC 7501. It remembers one thing between views: that a run ended
 * here, seen as the run going idle or as an answer newer than the ones there when the session opened (a short run can
 * end between two views). Then the status says `done` (or `error`) until the person does something here (`seen`), or a
 * new run starts.
 */
export class StatusTracker {
    #session: number | undefined;
    /** The newest answer known: one after it is news. */
    #answered = 0;
    #ended: StatusReport | undefined;

    /** The status now. `signIn`: the server refused the sign-in. */
    status(view: SessionView | undefined, signIn = false): StatusReport {
        if (signIn) {
            return {
                state: "blocked",
                kind: "auth",
                msg: "Pi Pocket refused the sign-in: run pocket-tui login",
            };
        }

        if (view === undefined) {
            this.#session = undefined;
            this.#ended = undefined;

            return { state: "idle", msg: "Pick a session" };
        }

        if (view.id !== this.#session) {
            this.#session = view.id;
            this.#answered = newestId(view);
            this.#ended = undefined;
        }

        if (view.live.busy) {
            this.#ended = undefined;
        } else {
            const answer = lastAnswer(view);

            if (answer !== undefined && answer.id > this.#answered) {
                this.#answered = answer.id;
                this.#ended = outcome(answer, view.title);
            }
        }

        const waiting = view.approvals[0];

        if (waiting !== undefined) {
            return blockedBy(waiting);
        }

        if (view.live.busy) {
            const running = (view.live.tools ?? []).find((slot) => slot.status !== "done");

            return {
                state: "working",
                msg:
                    running === undefined
                        ? `Pi works: ${view.title}`
                        : `Pi runs ${running.name}: ${view.title}`,
            };
        }

        return this.#ended ?? { state: "idle", msg: view.title };
    }

    /** A run ended, and the person has not seen it yet. */
    get ended(): boolean {
        return this.#ended !== undefined;
    }

    /** The person saw how the run ended: the status goes back to idle. */
    seen(): void {
        this.#ended = undefined;
    }
}
