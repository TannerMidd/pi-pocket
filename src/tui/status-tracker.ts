/**
 * OSC 7501 program-status tracker for the active session: remembers when a run ended (`done` or `error`) until the
 * person interacts or starts a new run, and maps approvals, subagent waits, retries, and rate limits to status reports.
 */
import type { ClientEntry } from "../server/projection.ts";
import type { StatusReport } from "./rex.ts";
import type { Approval, SessionView } from "./state.ts";
import { blocksText } from "./transcript-rows.ts";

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

    const said = firstLine(blocksText(answer.blocks));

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

        const waitingSubagent = view.subagents.find((agent) => agent.waiting === true);

        if (waitingSubagent !== undefined) {
            const detail =
                waitingSubagent.approval === undefined
                    ? `Subagent ${waitingSubagent.name} waits for approval`
                    : `Subagent ${waitingSubagent.name}: Allow ${waitingSubagent.approval.tool}: ${waitingSubagent.approval.subject}`;

            return { state: "blocked", kind: "permission", msg: detail };
        }

        if (view.live.limit !== undefined) {
            return {
                state: "working",
                msg: `Waiting for ${view.live.limit.provider}'s limit: ${view.title}`,
            };
        }

        if (view.live.generation?.retry !== undefined) {
            return {
                state: "working",
                msg: `Retrying: ${view.live.generation.retry.error}`,
            };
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
