/**
 * Rex and terminal protocol outputs for pocket-tui: OSC 7501 program status, OSC 7502 resume command, OSC 2 terminal
 * title, OSC 52 + native clipboard copy, desktop URL opening, plus pure helpers that derive status-strip and people
 * summaries from live state.
 */
import { getNativeClipboard } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { sanitizeChildEnv } from "./env.ts";
import type { LiveState } from "./live.ts";
import type { ResumeCommand, StatusReport } from "./rex.ts";
import { sanitizeLine, validateHttpUrl } from "./sanitize.ts";
import { StatusTracker } from "./status-tracker.ts";
import type { StatusStripOptions } from "./status-bar.ts";
import type { ResumeOutput, StatusOutput, TitleOutput } from "./terminal.ts";

export type ScreenMode = "picker" | "session";

/** Derive the OSC 2 terminal window/tab title for the current mode and live state. */
export function windowTitle(mode: ScreenMode, state: LiveState): string {
    if (state.signIn) {
        return "π Sign in required";
    }

    if (mode === "picker") {
        return "π Pi Pocket";
    }

    if (state.missing !== undefined) {
        return "π Not found";
    }

    if (state.view !== undefined) {
        return `π ${state.view.title}`;
    }

    return `π Session #${state.session ?? ""}`;
}

/** Derive status-strip counts and typing text from live state. */
export function deriveStatusStripOptions(
    state: LiveState,
    tick: number,
    scrolledUp = false,
): StatusStripOptions {
    const summary = state.sessions.find((session) => session.id === state.session);
    const backgroundCount = summary?.background ?? 0;
    const shellCount =
        state.session === undefined
            ? 0
            : state.runningShells.filter((each) => each.sessionId === state.session).length;
    const subagentCount = (state.view?.subagents ?? []).filter(
        (agent) => agent.busy || agent.waiting === true || agent.reporting === true,
    ).length;
    const othersTyping = state.presence
        .filter((person) => person.id !== state.me?.id && person.typing !== undefined)
        .map((person) => sanitizeLine(person.name));
    const typingText =
        othersTyping.length === 0 ? undefined : `${othersTyping.slice(0, 2).join(", ")} typing…`;
    const peopleCount =
        state.presence.length > 0 ? state.presence.length : (state.view?.viewers.length ?? 0);

    return {
        tick,
        backgroundCount,
        shellCount,
        subagentCount,
        peopleCount,
        scrolledUp,
        ...(typingText === undefined ? {} : { typingText }),
    };
}

/** Format a compact flash summary of everyone currently present in the open session. */
export function formatPeopleSummary(state: LiveState): string {
    const people = state.presence;

    if (people.length === 0) {
        const viewers = state.view?.viewers ?? [];

        return viewers.length === 0
            ? "Only you here."
            : `Here: ${viewers.map(sanitizeLine).join(", ")}`;
    }

    const described = people.map((person) => {
        const tag =
            person.typing !== undefined ? " (typing)" : person.away === true ? " (away)" : "";

        return `${sanitizeLine(person.name)}${tag}`;
    });

    return `Here (${people.length}): ${described.join(", ")}`;
}

export interface RexBridgeOptions {
    status: StatusOutput;
    resume: ResumeOutput;
    title?: TitleOutput;
    resumeCommand: (session: number | undefined) => ResumeCommand;
}

/** Coordinates OSC 7501 status, OSC 7502 resume, and OSC 2 terminal title outputs. */
export class RexBridge {
    readonly #tracker = new StatusTracker();
    readonly #options: RexBridgeOptions;

    constructor(options: RexBridgeOptions) {
        this.#options = options;
    }

    get ended(): boolean {
        return this.#tracker.ended;
    }

    /** Mark a finished run as seen by the person and immediately refresh terminal status. */
    markSeen(mode: ScreenMode, state: LiveState): void {
        if (this.#tracker.ended) {
            this.#tracker.seen();
            this.report(mode, state);
        }
    }

    /** Report the current session or picker resume command (OSC 7502). */
    reportResume(session: number | undefined): void {
        this.#options.resume.report(this.#options.resumeCommand(session));
    }

    /** Push current OSC 7501 status and OSC 2 title to the terminal (explicitly handles picker/loading/missing/auth). */
    report(mode: ScreenMode, state: LiveState): void {
        let status: StatusReport;

        if (state.signIn) {
            status = this.#tracker.status(undefined, true);
        } else if (mode === "picker") {
            status = this.#tracker.status(undefined, false);
        } else if (state.missing !== undefined) {
            // Reset previous session's tracker state and emit an explicit missing status instead of leaving stale state.
            this.#tracker.status(undefined, false);
            status = { state: "error", msg: state.missing };
        } else if (state.session !== undefined && state.view === undefined) {
            this.#tracker.status(undefined, false);
            status = { state: "idle", msg: `Loading session #${state.session}` };
        } else {
            status = this.#tracker.status(state.view, false);
        }

        this.#options.status.set(status);
        this.#options.title?.set(windowTitle(mode, state));
    }

    /** Re-emit status and resume after returning from a suspended terminal (SIGCONT). */
    resumed(): void {
        this.#options.status.again();
        this.#options.resume.again();
    }
}

/** Copy text using OSC 52 (works over SSH / Rex / tmux) and native clipboard when available. */
export function copyToClipboard(
    text: string,
    options: { write?: (data: string) => void; native?: boolean } = {},
): void {
    const write = options.write ?? ((data: string) => process.stdout.write(data));

    try {
        const encoded = Buffer.from(text, "utf8").toString("base64");

        write(`\x1b]52;c;${encoded}\x1b\\`);
    } catch {
        // Ignore output write errors.
    }

    if (options.native === false) {
        return;
    }

    try {
        void getNativeClipboard()
            ?.setText?.(text)
            ?.catch(() => {});
    } catch {
        // Native clipboard is optional (headless / remote sessions).
    }
}

/**
 * Open a validated absolute `http:` or `https:` URL in the desktop's browser with a sanitized child environment
 * (never inheriting `PI_POCKET_TOKEN` or `OSC7577_TOKEN`). Returns true when the URL was valid and launch was attempted.
 */
export function openUrl(
    url: string,
    options: { env?: NodeJS.ProcessEnv; command?: string } = {},
): boolean {
    const valid = validateHttpUrl(url);

    if (valid === undefined) {
        return false;
    }

    const command =
        options.command ??
        (process.platform === "darwin"
            ? "open"
            : process.platform === "win32"
              ? "explorer"
              : "xdg-open");

    try {
        spawn(command, [valid], {
            detached: true,
            stdio: "ignore",
            env: sanitizeChildEnv(options.env ?? process.env),
        })
            .on("error", () => {})
            .unref();

        return true;
    } catch {
        return false;
    }
}
