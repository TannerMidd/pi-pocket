/**
 * OSC 7501 program-status tracker for the active session: remembers when a run ended (`done` or `error`) until the
 * person interacts or starts a new run, and maps approvals, subagent waits, retries, and rate limits to status reports.
 */
import type { ClientEntry } from "../server/projection.ts";
import type { LiveState } from "./live-types.ts";
import type { StatusReport } from "./rex.ts";
import type { Approval, SessionView } from "./state.ts";
import { blocksText } from "./transcript-rows.ts";

export type ScreenMode = "picker" | "session";

/** Canonical program-status snapshot shared by both Rex (OSC 7501) and Herdr reporters. */
export interface ProgramStatusSnapshot {
    /** Exact OSC 7501 report consumed by Rex. */
    report: StatusReport;
    /** Active session ID when viewing a session, or undefined on the start screen / picker. */
    session: number | undefined;
    /** Number of approvals or questions waiting in the open session (0 when not blocked on approvals). */
    waitingCount: number;
    /** Classification of pending waiting items when `waitingCount > 0`. */
    waitingKind?: "approval" | "question" | "mixed";
    /** True when the server rejected authentication (`401`). */
    signIn: boolean;
    /** True when the connection is lost or reconnecting after a disconnect. */
    disconnected: boolean;
}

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

/**
 * Single source of truth for pocket-tui's program status, shared by both the Rex (OSC 7501) and Herdr reporters.
 */
export function deriveProgramStatus(
    tracker: StatusTracker,
    mode: ScreenMode,
    state: LiveState,
): ProgramStatusSnapshot {
    const session = mode === "session" ? state.session : undefined;
    const signIn = state.signIn;
    const disconnected = !signIn && (state.connection === "closed" || state.reconnectAttempt > 0);
    let report: StatusReport;

    if (signIn) {
        report = tracker.status(undefined, true);
    } else if (mode === "picker") {
        report = tracker.status(undefined, false);
    } else if (state.missing !== undefined) {
        // Reset previous session's tracker state and emit an explicit missing status instead of leaving stale state.
        tracker.status(undefined, false);
        report = { state: "error", msg: state.missing };
    } else if (state.session !== undefined && state.view === undefined) {
        tracker.status(undefined, false);
        report = { state: "idle", msg: `Loading session #${state.session}` };
    } else {
        report = tracker.status(state.view, false);
    }

    let waitingCount = 0;
    let waitingKind: "approval" | "question" | "mixed" | undefined;

    if (report.state === "blocked" && !signIn && state.view !== undefined) {
        if (state.view.approvals.length > 0) {
            waitingCount = state.view.approvals.length;
            const allQuestions = state.view.approvals.every((each) => each.form !== undefined);
            const allApprovals = state.view.approvals.every((each) => each.form === undefined);

            waitingKind = allQuestions ? "question" : allApprovals ? "approval" : "mixed";
        } else {
            const waitingSubagents = state.view.subagents.filter((agent) => agent.waiting === true);

            if (waitingSubagents.length > 0) {
                waitingCount = waitingSubagents.length;
                waitingKind = "approval";
            }
        }
    }

    return {
        report,
        session,
        waitingCount,
        ...(waitingKind === undefined ? {} : { waitingKind }),
        signIn,
        disconnected,
    };
}
