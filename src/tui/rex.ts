/**
 * Rex terminal helpers for pocket-tui: delegates OSC 7501 Program Status and OSC 7577 Program Resume encoding to
 * `@earendil-works/pi-tui`, keeping OSC 2 title formatting, startup status-support detection, and `resumeArgv`.
 */
import {
    formatProgramResume,
    formatProgramStatus,
    type ProgramResumeCommand,
    type ProgramResumeSender,
    takeProgramResumeToken,
} from "@earendil-works/pi-tui";
import { createHash } from "node:crypto";
import { RESUME_TOKEN_ENV, RESUME_TOKEN_SHAPE } from "./env.ts";

export { RESUME_TOKEN_ENV };

/** The states a status report can say. `clear` is not a state: it removes the record. */
export type ProgramState = "idle" | "working" | "blocked" | "done" | "error";

/** What a blocked program waits for. */
export type BlockedKind = "permission" | "question" | "auth";

/** One status report for the root record (no `id`): each one replaces the record whole. */
export interface StatusReport {
    state: ProgramState | "clear";
    /** With `blocked` only. */
    kind?: BlockedKind;
    /** One line of text. Control characters become spaces, and the text is cut to the spec's limit. */
    msg?: string;
}

/** The command that brings the program back: its program (a bare name on PATH, or an absolute path) and arguments. */
export type ResumeCommand = ProgramResumeCommand;

/** Who reports, and when, in seconds since the Unix epoch: the terminal ignores a report far from its clock. */
export type ResumeSender = ProgramResumeSender;

/** The program's stable name, in every report: a report replaces its record, so a key left out is gone. */
export const STATUS_APP = "pocket-tui";

/** The feature query, then primary device attributes, which every terminal answers. */
export const STATUS_QUERY = "\x1b]7501;?\x1b\\";
export const DEVICE_ATTRIBUTES_QUERY = "\x1b[c";

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const MSG_BYTES = 2048;
const TITLE_BYTES = 192;
const PROBE_SENDER: ProgramResumeSender = { token: "0".repeat(22), pid: 1, time: 0 };

/** An OSC 2 terminal title sequence, sanitized to one line within 192 UTF-8 bytes. */
export function terminalTitle(title: string): string {
    return `\x1b]2;${oneLine(title, TITLE_BYTES)}\x1b\\`;
}

/**
 * Text as one line a report can carry: control characters (newlines and tabs too) become spaces, runs of spaces
 * shrink to one, and the text is cut to `maxBytes` of UTF-8 on a whole character. A lone surrogate becomes U+FFFD.
 */
export function oneLine(text: string, maxBytes: number): string {
    const flat = text.toWellFormed().replace(CONTROL, " ").replace(/\s+/g, " ").trim();
    let bytes = 0;
    let out = "";

    for (const char of flat) {
        const size = Buffer.byteLength(char, "utf8");

        if (bytes + size > maxBytes) {
            break;
        }

        bytes += size;
        out += char;
    }

    return out.trimEnd();
}

/** An OSC 7501 report encoded by `@earendil-works/pi-tui`. */
export function statusReport(report: StatusReport, app = STATUS_APP): string {
    if (report.state === "clear") {
        return formatProgramStatus({ state: "clear" });
    }

    const message = oneLine(report.msg ?? "", MSG_BYTES);

    return formatProgramStatus({
        state: report.state,
        app,
        ...(report.state === "blocked" && report.kind !== undefined ? { kind: report.kind } : {}),
        ...(message === "" ? {} : { message }),
    });
}

/** Whether two reports would leave the same record: a program need not send the same one twice. */
export function sameReport(a: StatusReport | undefined, b: StatusReport | undefined): boolean {
    return a !== undefined && b !== undefined && statusReport(a) === statusReport(b);
}

/**
 * What the terminal's answers to `STATUS_QUERY` and `DEVICE_ATTRIBUTES_QUERY` say: `true` when the status reply comes
 * before the device attributes, `false` when the device attributes come first (or alone), and undefined while neither
 * has come.
 */
export function statusSupport(input: string): boolean | undefined {
    const reply = /\x1b\]7501;\?[^\x07\x1b]*(?:\x07|\x1b\\)/.exec(input);
    const attributes = /\x1b\[\?[0-9;]*c/.exec(input);

    if (reply === null && attributes === null) {
        return undefined;
    }

    if (reply === null) {
        return false;
    }

    return attributes === null || reply.index < attributes.index;
}

/**
 * Take the OSC 7577 token out of `env` via `@earendil-works/pi-tui`, returning it only when it matches the spec's
 * token shape (22 to 64 of `[A-Za-z0-9_-]`).
 */
export function takeResumeToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const token = takeProgramResumeToken(env);

    return token !== undefined && RESUME_TOKEN_SHAPE.test(token) ? token : undefined;
}

/** SHA-256 of `body:token` as 64 hex digits (used to verify OSC 7577 spec test vectors). */
export function resumeMac(body: string, token: string): string {
    return createHash("sha256").update(`${body}:${token}`, "utf8").digest("hex");
}

/** Whether `@earendil-works/pi-tui`'s OSC 7577 encoder accepts `command`. */
export function canResume(command: ResumeCommand): boolean {
    return formatProgramResume(command, PROBE_SENDER) !== undefined;
}

/**
 * The command that brings pocket-tui back to `session` on `url`: `pocket-tui` by name when that name on PATH is this
 * program, else Node and this program's script, both absolute. The token is never in it: a resumed run reads the saved
 * sign-in.
 */
export function resumeArgv(options: {
    /** The `pocket-tui` that PATH finds, as a real path, if any. */
    onPath: string | undefined;
    /** This program's script, as a real path. */
    script: string;
    /** Node, as an absolute path. */
    node: string;
    url: string;
    session: number | undefined;
    /** Optional explicit non-secret mouse override to preserve across Rex resume. */
    mouseOverride?: boolean | undefined;
    /** Optional explicit non-secret clipboard policy to preserve across Rex resume. */
    clipboardPolicy?: "terminal" | "native" | "both" | "off" | undefined;
}): string[] {
    const program =
        options.onPath === options.script ? ["pocket-tui"] : [options.node, options.script];

    // Never serialize `--allow-insecure-http` into resume argv; resume re-evaluates profile.json consent.
    return [
        ...program,
        "--url",
        options.url,
        ...(options.session === undefined ? [] : ["--session", String(options.session)]),
        ...(options.mouseOverride === true
            ? ["--mouse"]
            : options.mouseOverride === false
              ? ["--no-mouse"]
              : []),
        ...(options.clipboardPolicy === undefined ? [] : ["--clipboard", options.clipboardPolicy]),
    ];
}
