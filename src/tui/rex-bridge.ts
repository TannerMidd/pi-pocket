/**
 * Rex and terminal protocol outputs for pocket-tui: OSC 7501 program status, OSC 7577 resume command, OSC 2 terminal
 * title, OSC 52 + native clipboard copy, desktop URL opening, plus pure helpers that derive status-strip and people
 * summaries from live state.
 */
import { getNativeClipboard } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import type { SendMode } from "./composer-strips.ts";
import { sanitizeChildEnv } from "./env.ts";
import { defined } from "./format.ts";
import { type HerdrReporter, mapProgramStatusToHerdr } from "./herdr.ts";
import type { LiveState } from "./live-types.ts";
import type { ResumeCommand } from "./rex.ts";
import { sanitizeLine, validateHttpUrl } from "./sanitize.ts";
import {
    deriveProgramStatus,
    type ProgramStatusSnapshot,
    type ScreenMode,
    StatusTracker,
} from "./status-tracker.ts";
import type { StatusStripOptions } from "./status-bar.ts";
import type { ResumeOutput, StatusOutput, TitleOutput } from "./terminal.ts";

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

/** Derive status-strip counts, other-session waits, and typing text from live state. */
export function deriveStatusStripOptions(
    state: LiveState,
    tick: number,
    scrolledUp = false,
    extra: {
        cardFocused?: boolean | undefined;
        replacedWaitNotice?: string | undefined;
        sessionsKey?: string | undefined;
        sendMode?: SendMode | undefined;
        hasDraft?: boolean | undefined;
        sendModeExplicit?: boolean | undefined;
        showSendMode?: boolean | undefined;
    } = {},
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
    const otherWaitingCount = state.sessions.filter(
        (session) =>
            session.id !== state.session && session.archived !== true && session.waiting === true,
    ).length;
    const othersTyping = state.presence
        .filter((person) => person.id !== state.me?.id && person.typing !== undefined)
        .map((person) => sanitizeLine(person.name));
    const typingText =
        othersTyping.length === 0 ? undefined : `${othersTyping.slice(0, 2).join(", ")} typing…`;
    const peopleCount =
        state.presence.length > 0 ? state.presence.length : (state.view?.viewers.length ?? 0);

    const hasQueue = (state.view?.inbox.length ?? 0) + (state.view?.held.length ?? 0) > 0;
    const showSendMode =
        extra.showSendMode ??
        (state.view?.live.busy === true &&
            state.view.approvals.length === 0 &&
            (extra.hasDraft === true || hasQueue || extra.sendModeExplicit === true));

    return {
        tick,
        backgroundCount,
        shellCount,
        subagentCount,
        otherWaitingCount,
        peopleCount,
        scrolledUp,
        ...defined({
            cardFocused: extra.cardFocused,
            replacedWaitNotice: extra.replacedWaitNotice,
            sessionsKey: extra.sessionsKey,
            sendMode: extra.sendMode,
            typingText,
        }),
        ...(showSendMode ? { showSendMode: true } : {}),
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
    title?: TitleOutput | undefined;
    herdr?: HerdrReporter | undefined;
    resumeCommand: (session: number | undefined) => ResumeCommand;
}

/** Coordinates OSC 7501 status, OSC 7577 resume, OSC 2 terminal title, and optional Herdr lifecycle outputs. */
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

    /** Report the current session or picker resume command (OSC 7577). */
    reportResume(session: number | undefined): void {
        this.#options.resume.report(this.#options.resumeCommand(session));
    }

    /** Push current OSC 7501 status, OSC 2 title, and Herdr state from the single shared `deriveProgramStatus`. */
    report(mode: ScreenMode, state: LiveState): void {
        const snapshot = deriveProgramStatus(this.#tracker, mode, state);

        this.#options.status.set(snapshot.report);
        this.#options.title?.set(windowTitle(mode, state));
        this.#reportHerdr(mode, state, snapshot);
    }

    #reportHerdr(mode: ScreenMode, state: LiveState, snapshot: ProgramStatusSnapshot): void {
        const herdr = this.#options.herdr;

        if (herdr === undefined) {
            return;
        }

        // Skip the transient mid-transition frame inside `Screen.openSession()` where `live.open(id)` fires
        // synchronously while `#mode` is still `"picker"` right before `#showSession()` sets `#mode = "session"`.
        if (mode === "picker" && state.session !== undefined) {
            return;
        }

        const mapped = mapProgramStatusToHerdr(snapshot);
        const resumeArgv = this.#options.resumeCommand(snapshot.session).argv;

        herdr.report({
            state: mapped.state,
            ...defined({ message: mapped.message, sessionId: snapshot.session }),
            resumeArgv,
        });
    }

    /** Re-emit status, resume, and Herdr state after returning from a suspended terminal (SIGCONT). */
    resumed(): void {
        this.#options.status.again();
        this.#options.resume.again();
        this.#options.herdr?.resumed();
    }

    /** Cancel pending background reports without releasing Herdr pane ownership (called from `Screen.stop()`). */
    stop(): void {
        this.#options.herdr?.cancelPending();
    }
}

export type ClipboardPolicy = "terminal" | "native" | "both" | "off";

/** Maximum UTF-8 bytes sent via OSC 52 by default (prevents unbounded terminal escape payloads). */
export const DEFAULT_MAX_CLIPBOARD_BYTES = 100 * 1024;

export interface CopyResult {
    ok: boolean;
    status: "copied" | "requested" | "disabled" | "failed";
    truncated: boolean;
    message: string;
}

/**
 * Choose the default clipboard destination policy:
 * - respects explicit `POCKET_TUI_CLIPBOARD` (`terminal` | `native` | `both` | `off`)
 * - defaults to `terminal` (OSC 52 only) on remote SSH sessions so copies never hit the remote host's clipboard
 * - defaults to `both` on local sessions
 */
export function detectClipboardPolicy(env: NodeJS.ProcessEnv = process.env): ClipboardPolicy {
    const raw = (env.POCKET_TUI_CLIPBOARD ?? "").trim().toLowerCase();

    if (raw === "terminal" || raw === "native" || raw === "both" || raw === "off") {
        return raw;
    }

    if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) {
        return "terminal";
    }

    return "both";
}

function truncateUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
    if (Buffer.byteLength(text, "utf8") <= maxBytes) {
        return { text, truncated: false };
    }

    let bytes = 0;
    let end = 0;

    for (const ch of text) {
        const size = Buffer.byteLength(ch, "utf8");

        if (bytes + size > maxBytes) {
            break;
        }

        bytes += size;
        end += ch.length;
    }

    return { text: text.slice(0, end), truncated: true };
}

export interface NativeClipboardLike {
    setText?(text: string): Promise<void> | void;
}

/**
 * Copy text honoring clipboard policy (`terminal` | `native` | `both` | `off`) and byte cap.
 * Awaits native clipboard writes and reports `"Copy requested"` when only OSC 52 succeeded since terminals cannot
 * acknowledge receipt.
 */
export async function copyToClipboard(
    text: string,
    options: {
        write?: (data: string) => void;
        native?: boolean;
        nativeClipboard?: NativeClipboardLike;
        policy?: ClipboardPolicy;
        maxBytes?: number;
    } = {},
): Promise<CopyResult> {
    const policy =
        options.policy ?? (options.native === false ? "terminal" : detectClipboardPolicy());

    if (policy === "off") {
        return {
            ok: false,
            status: "disabled",
            truncated: false,
            message: "Clipboard copy is disabled (POCKET_TUI_CLIPBOARD=off).",
        };
    }

    const maxBytes = options.maxBytes ?? DEFAULT_MAX_CLIPBOARD_BYTES;
    const { text: payload, truncated } = truncateUtf8Bytes(text, maxBytes);
    const write = options.write ?? ((data: string) => process.stdout.write(data));
    let oscSent = false;
    let nativeSent = false;

    if (policy === "terminal" || policy === "both") {
        try {
            const encoded = Buffer.from(payload, "utf8").toString("base64");

            write(`\x1b]52;c;${encoded}\x1b\\`);
            oscSent = true;
        } catch {
            // Ignore terminal write failure; fall back to native if policy allows.
        }
    }

    if ((policy === "native" || policy === "both") && options.native !== false) {
        try {
            const clip = options.nativeClipboard ?? getNativeClipboard();

            if (clip?.setText !== undefined) {
                await clip.setText(payload);
                nativeSent = true;
            }
        } catch {
            // Native clipboard is optional (headless / remote sessions); fall back to OSC 52 status if sent.
        }
    }

    const trimNote = truncated ? ` (trimmed to ${Math.round(maxBytes / 1024)} KiB)` : "";
    const status: CopyResult["status"] = nativeSent ? "copied" : oscSent ? "requested" : "failed";
    const message = nativeSent
        ? `Copied to clipboard${trimNote}.`
        : oscSent
          ? `Copy requested via terminal${trimNote}.`
          : "Clipboard copy unavailable in this terminal.";

    return { ok: nativeSent || oscSent, status, truncated, message };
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
