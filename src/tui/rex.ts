/**
 * Rex's terminal protocols, as pocket-tui sends them: Program Status (OSC 7501,
 * https://www.superlogical.com/rex/docs/build/program-status) and Program Resume (OSC 7577,
 * https://www.superlogical.com/rex/docs/build/program-resume). Everything here is pure: it builds and reads bytes, and
 * writes none.
 */
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";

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

/** The program's stable name, in every report: a report replaces its record, so a key left out is gone. */
export const STATUS_APP = "pocket-tui";

/** The feature query, then primary device attributes, which every terminal answers. */
export const STATUS_QUERY = "\x1b]7501;?\x1b\\";
export const DEVICE_ATTRIBUTES_QUERY = "\x1b[c";

const ESC = "\x1b";
const ST = `${ESC}\\`;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
const APP = /^[A-Za-z0-9_.+-]{1,32}$/;
/** Decoded limits: `msg` 2048 bytes (2732 encoded), `title` 192. */
const MSG_BYTES = 2048;
const TITLE_BYTES = 192;

/** An OSC 2 terminal title sequence, sanitized to one line within 192 UTF-8 bytes. */
export function terminalTitle(title: string): string {
    return `${ESC}]2;${oneLine(title, TITLE_BYTES)}${ST}`;
}

/**
 * Text as one line a report can carry: control characters (newlines and tabs too) become spaces, runs of spaces
 * shrink to one, and the text is cut to `maxBytes` of UTF-8 on a whole character. A lone surrogate, which has no UTF-8,
 * becomes U+FFFD.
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

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** An OSC 7501 report: `state`, `app`, `kind` (blocked only), and `msg` as base64 of one line of UTF-8. */
export function statusReport(report: StatusReport, app = STATUS_APP): string {
    const pairs = [`state=${report.state}`];

    if (report.state !== "clear" && APP.test(app)) {
        pairs.push(`app=${app}`);
    }

    if (report.state === "blocked" && report.kind !== undefined) {
        pairs.push(`kind=${report.kind}`);
    }

    const msg = report.state === "clear" ? "" : oneLine(report.msg ?? "", MSG_BYTES);

    if (msg !== "") {
        pairs.push(`msg=${base64(msg)}`);
    }

    return `${ESC}]7501;${pairs.join(":")}${ST}`;
}

/** Whether two reports would leave the same record: a program need not send the same one twice. */
export function sameReport(a: StatusReport | undefined, b: StatusReport | undefined): boolean {
    return a !== undefined && b !== undefined && statusReport(a) === statusReport(b);
}

/**
 * What the terminal's answers to `STATUS_QUERY` and `DEVICE_ATTRIBUTES_QUERY` say: `true` when the status reply comes
 * before the device attributes, `false` when the device attributes come first (or alone), and undefined while neither
 * has come. A terminal answers in order, so the first of the two decides.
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

// ─── Program Resume (OSC 7577) ───────────────────────────────────────────────────────────────────────────────────────

/** The variable through which the terminal gives the first process of each pane its token. */
export const RESUME_TOKEN_ENV = "OSC7577_TOKEN";

/** A token as the spec requires the terminal to make it: 22 to 64 of `[A-Za-z0-9_-]`. */
const TOKEN = /^[A-Za-z0-9_-]{22,64}$/;

/**
 * The terminal's token, taken out of `env` so that no process this one starts inherits it (a program that reports must
 * not pass it on). Undefined when the terminal gave none, or one that breaks the spec's form: then no report goes.
 */
export function takeResumeToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
    const token = env[RESUME_TOKEN_ENV];

    delete env[RESUME_TOKEN_ENV];

    return token !== undefined && TOKEN.test(token) ? token : undefined;
}

/** The command that brings the program back: its program (a bare name on PATH, or an absolute path) and arguments. */
export interface ResumeCommand {
    argv: readonly string[];
    /** An absolute folder to resume in. */
    cwd?: string;
}

/** Who reports, and when, in seconds since the Unix epoch: the terminal ignores a report far from its clock. */
export interface ResumeSender {
    token: string;
    pid: number;
    time: number;
}

/** The longest report every terminal must take, and the most arguments. */
const RESUME_BYTES = 2048;
const RESUME_ARGS = 64;
const CONTROL_ONE = /[\u0000-\u001f\u007f-\u009f]/;

/** The `mac` of a body: SHA-256 of the body, one `:`, and the token, as 64 hex digits. Plain SHA-256, not an HMAC. */
export function resumeMac(body: string, token: string): string {
    return createHash("sha256").update(`${body}:${token}`, "utf8").digest("hex");
}

function sealed(pairs: readonly string[], sender: ResumeSender): string {
    const body = [`pid=${sender.pid}`, `time=${sender.time}`, ...pairs].join(":");

    return `${ESC}]7577;${body}:mac=${resumeMac(body, sender.token)}${ST}`;
}

const reportable = (text: string) => text.isWellFormed() && !CONTROL_ONE.test(text);

/** Whether the protocol can carry `command`: no control characters, a bare or absolute program, an absolute cwd. */
export function canResume(command: ResumeCommand): boolean {
    const [program] = command.argv;

    if (program === undefined || command.argv.length > RESUME_ARGS) {
        return false;
    }

    const bare = program !== "" && !program.startsWith("-") && !program.includes("/");

    if (!bare && !isAbsolute(program)) {
        return false;
    }

    if (command.cwd !== undefined && !(isAbsolute(command.cwd) && reportable(command.cwd))) {
        return false;
    }

    return command.argv.every(reportable);
}

/**
 * An OSC 7577 report of `command`, or undefined when the protocol cannot carry it or it is longer than every terminal
 * must take. Then send `resumeClear`, so that an older command is not resumed in its place.
 */
export function resumeReport(command: ResumeCommand, sender: ResumeSender): string | undefined {
    if (!canResume(command)) {
        return undefined;
    }

    const pairs = [`argv=${command.argv.map(base64).join(",")}`];

    if (command.cwd !== undefined) {
        pairs.push(`cwd=${base64(command.cwd)}`);
    }

    const report = sealed(pairs, sender);

    return Buffer.byteLength(report, "utf8") <= RESUME_BYTES ? report : undefined;
}

/** An OSC 7577 report that removes the sender's command: sent when the person quits, never at SIGHUP or SIGTERM. */
export function resumeClear(sender: ResumeSender): string {
    return sealed(["clear=1"], sender);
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
    /** Optional explicit non-secret mouse override to preserve across Rex resume (finding 34). */
    mouseOverride?: boolean | undefined;
    /** Optional non-secret insecure-HTTP override to preserve across Rex resume (finding 34). */
    allowInsecureHttp?: boolean | undefined;
    /** Optional explicit non-secret clipboard policy to preserve across Rex resume (finding 57). */
    clipboardPolicy?: "terminal" | "native" | "both" | "off" | undefined;
}): string[] {
    const program =
        options.onPath === options.script ? ["pocket-tui"] : [options.node, options.script];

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
        ...(options.allowInsecureHttp === true ? ["--allow-insecure-http"] : []),
        ...(options.clipboardPolicy === undefined ? [] : ["--clipboard", options.clipboardPolicy]),
    ];
}
