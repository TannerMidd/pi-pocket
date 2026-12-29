/**
 * `.status.json` in the drop-in folder: how each of the owner's drop-ins stands, for an agent (or a person) who writes
 * one. An agent cannot see the owner's notices, or the owner's tabs, so without it an edit that does not load looks like
 * one that does. The loader writes it (`reload.ts`); nothing reads it back.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Pocket, ViewSlot } from "../../types/pocket.d.ts";
import { HttpError } from "./errors.ts";

export const STATUS_FILE = ".status.json";
/** An error can quote what a module read: enough to mend it, not a page of it. */
const ERROR_LENGTH = 2000;

export interface DropInStatus {
    /**
     * `off`: the owner has not turned it on. `loaded`: its latest version runs. `kept`: the latest version did not load,
     * and the one before still runs. `failed`: it is on, and nothing of it runs.
     */
    state: "off" | "loaded" | "kept" | "failed";
    /** Why the latest version did not load. */
    error?: string;
    /** When Pi Pocket last tried to load it: compare it with when you saved the file. */
    triedAt?: string;
    /** How the present version of its browser module did in the owner's tabs. Absent until one of them loads it. */
    browser?: {
        state: "loaded" | "failed";
        failures?: BrowserFailure[];
        reportedAt: string;
    };
}

/**
 * What can go wrong with a drop-in in a tab, in the words the file has. A tab only names one of these: what the module
 * threw can quote what a person wrote, or a web page, and an agent would read it.
 */
const PROBLEMS = {
    import: "The browser module did not import: a syntax error, an import that is not there, or no connection. Check its files with node --check.",
    api: "Its pocketApi is not a version that this Pi Pocket loads.",
    "default-export": "The browser module has no default export function.",
    registration:
        "pocket refused what the module added while it started. Compare the call with the reference.",
    setup: "The default export threw, or its promise rejected.",
    stopped: "The module was stopped: it called pocket, or opened pages or sheets, without end.",
    "session-list":
        "A function for the session list threw, or gave a promise. The module was stopped.",
    view: "A view threw while it drew. The built-in one shows.",
    "file-viewer": "A file viewer threw while it drew. The built-in one shows.",
    "tool-result": "The component of a tool's result threw while it drew. The built-in one shows.",
    page: "A page threw while it drew.",
    sheet: "A sheet threw while it drew.",
    panel: "A panel threw while it drew.",
} as const;

/** Which view, or which member of `pocket`: also only words that Pi Pocket has. */
const SLOTS: Record<ViewSlot, true> = {
    workspace: true,
    sessions: true,
    navigation: true,
    topbar: true,
    home: true,
    conversation: true,
    message: true,
    turn: true,
    activity: true,
    composer: true,
    pip: true,
    assistant: true,
    work: true,
    links: true,
    running: true,
    subagents: true,
    peeks: true,
};
const MEMBERS = [
    "definePoint",
    "contribute",
    "provide",
    "view",
    "rail",
    "menu",
    "launcher",
    "page",
    "sheet",
    "panel",
    "status",
    "topbar",
    "place",
    "composerButton",
    "replyAction",
    "sessionChips",
    "sessionAction",
    "sessionFilter",
    "sessionSearch",
    "composerKey",
    "dictation",
    "speech",
    "fence",
    "mathInline",
    "surfaceComponent",
    "fileViewer",
    "mention",
    "toolCall",
] as const satisfies readonly (keyof Pocket)[];
const ERRORS = ["TypeError", "ReferenceError", "SyntaxError", "RangeError"] as const;

export interface BrowserFailure {
    problem: keyof typeof PROBLEMS;
    /** The view's slot, or the member of `pocket` that refused (`registration`). */
    part?: string;
    /** The kind of error, when it is one of JavaScript's own. */
    error?: (typeof ERRORS)[number];
    /** Where in the module's own files, from the drop-in folder: `atlas/index.js:12`. */
    at?: string;
    message: string;
}

/** What a tab says of the browser module at `url`: that it loaded, or one failure, with its place still to be checked. */
export type BrowserReport = { url: string } & (
    | { loaded: true; recovered: boolean }
    | { failure: BrowserFailure; place?: { path: string[]; line: number } }
);

/** How many failures of one version are kept: the first ones, which the others often follow from. */
export const MAX_FAILURES = 5;

/** A tab's report, with only what is known here taken from it. Anything else in it is refused, or left out. */
export function browserReport(body: Record<string, unknown>): BrowserReport {
    const { url, problem, part, error, file, line } = body;

    if (typeof url !== "string" || url.length > 500) {
        throw new HttpError(400, "url must be the browser module's address");
    }

    if (problem === "loaded") {
        return { url, loaded: true, recovered: body.recovered === true };
    }

    if (typeof problem !== "string" || !Object.hasOwn(PROBLEMS, problem)) {
        throw new HttpError(400, "problem must be one that Pi Pocket knows");
    }

    const kind = problem as keyof typeof PROBLEMS;
    const known =
        typeof part === "string" &&
        (kind === "view"
            ? Object.hasOwn(SLOTS, part)
            : kind === "registration" && (MEMBERS as readonly string[]).includes(part));

    return {
        url,
        failure: {
            problem: kind,
            ...(known ? { part } : {}),
            ...(ERRORS.includes(error as never) ? { error: error as (typeof ERRORS)[number] } : {}),
            message: PROBLEMS[kind],
        },
        ...(typeof file === "string" &&
        file.length <= 200 &&
        Number.isInteger(line) &&
        (line as number) > 0 &&
        (line as number) < 1_000_000
            ? { place: { path: file.split("/"), line: line as number } }
            : {}),
    };
}

export function statusOf(module: {
    enabled: boolean;
    running: boolean;
    error?: string;
    triedAt?: number;
    browser?: { failures: readonly BrowserFailure[]; at: number };
}): DropInStatus {
    const { enabled, running, error, triedAt, browser } = module;

    if (!enabled) {
        return { state: "off" };
    }

    return {
        state: error === undefined && running ? "loaded" : running ? "kept" : "failed",
        ...(error === undefined ? {} : { error: error.slice(0, ERROR_LENGTH) }),
        ...(triedAt === undefined ? {} : { triedAt: new Date(triedAt).toISOString() }),
        ...(browser === undefined
            ? {}
            : {
                  browser: {
                      ...(browser.failures.length === 0
                          ? { state: "loaded" as const }
                          : { state: "failed" as const, failures: [...browser.failures] }),
                      reportedAt: new Date(browser.at).toISOString(),
                  },
              }),
    };
}

/** Write the file whole, for its owner alone, when it says something new. A folder that takes no file has none. */
export function writeStatus(folder: string, extensions: Record<string, DropInStatus>): void {
    const target = join(folder, STATUS_FILE);
    const text = `${JSON.stringify({ about: "Written by Pi Pocket: how each drop-in here stands. Only the owner turns one on.", extensions }, null, 2)}\n`;
    const aside = join(folder, `${STATUS_FILE}.${randomUUID()}.tmp`);

    try {
        if (readFileSync(target, "utf8") === text) {
            return;
        }
    } catch {
        // Not there yet.
    }

    try {
        writeFileSync(aside, text, { mode: 0o600 });
        renameSync(aside, target);
    } catch {
        rmSync(aside, { force: true });
    }
}
