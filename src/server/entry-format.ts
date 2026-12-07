/**
 * What Pi Pocket writes into stored conversations: the kinds of its own entries, and the markers it puts into message
 * text. Stored entries and the web app depend on these exact values: never change them.
 */

/** How a file sent along with a message starts (`<file name="path">`): such parts show as the file's name only. */
export const FILE_BLOCK = '<file name="';
/**
 * How what Pi Pocket adds to a message for the model only starts (`<pocket-context …>`), such as where a passage asked
 * about came from: after the message's first part, such parts never show to people.
 */
export const CONTEXT_BLOCK = "<pocket-context";
/** The entry kind of a note about what a person did (`Commands.note`). */
export const NOTE_ENTRY = "pocket.note";
/** A user input with server-validated upload references. */
export const UPLOAD_INPUT = "pocket.upload-input";
/** A server-stamped user input carrying authoritative header bounds (`InputStamp`) in `data`. */
export const STAMPED_INPUT = "pocket.user-input";
/** The entry kind of a turn note (`turn-notes.ts`): not the person's words. */
export const TURN_NOTE_ENTRY = "pocket.turn-note";

export type TurnNoteData = { source: string; text: string };

/** Authoritative server-added header bounds recorded on a user entry at admission. */
export type InputStamp = {
    /** Exact UTF-16 length of the server-added `[from: Name] ` prefix (`0` when none was added). */
    fromLen: number;
    /** Exact ref stamped by the server (`"m41"`), if this message received an authoritative ref. */
    ref?: string;
    /**
     * Exact UTF-16 offset of the generated ref span when embedded inside a server trust line
     * (such as a verified owner relay message). Absent when `[ref: mN] ` immediately follows `fromLen`.
     */
    refStart?: number;
    /**
     * Exact UTF-16 length of the server-added ref span: `[ref: mN] ` right after `fromLen` when
     * `refStart` is absent, or the generated span at `refStart` (e.g. `" [ref: mN]"`) when set.
     */
    refLen: number;
};

/** One server-verified human request block attached to a delegated handoff/follow-up/helper card. */
export type DelegationCardRequest = {
    ref: string;
    from: string;
    role: "owner" | "guest";
    channel: "web" | "relay" | "schedule" | "watch" | "webhook";
    connector?: string;
    at: number;
    text: string;
    attachmentCount: number;
    cut?: true;
    expanded?: true;
    redacted?: true;
    trimmed?: true;
    normalized?: true;
    omittedContext?: true;
};

/** Approved plan metadata attached to a planned handoff card. */
export type DelegationCardPlan = {
    id: string;
    slot: string;
    index: string;
    approvedBy: string;
    via?: "web" | "relay";
    summary: string;
    title: string;
};

/**
 * Server-authored structured card metadata recorded on `STAMPED_INPUT` / `UPLOAD_INPUT` `entry.data`
 * for delegated handoffs, follow-ups, and helpers. Projected verbatim by `projection.ts` so the
 * browser never parses `<human-request>` tags from untrusted text.
 */
export type DelegationCardData = {
    kind: "handoff" | "followUp" | "helper";
    sender: {
        kind: "linked" | "pip" | "subagent" | "antigravity";
        address?: string;
        name?: string;
    };
    requests: DelegationCardRequest[];
    notes?: string;
    task?: string;
    plan?: DelegationCardPlan;
    stageHandoff?: string;
    omittedGuestCount?: number;
    omittedInheritedCount?: number;
    omittedInheritedChars?: number;
    omittedContextCount?: number;
    omittedContextChars?: number;
    droppedActiveCount?: number;
};

/** Whether an entry kind represents a user input message to Pi. */
export function isUserEntryKind(kind: string | undefined): boolean {
    return kind === "pi.user" || kind === UPLOAD_INPUT || kind === STAMPED_INPUT;
}

const VALID_REF = /^m[1-9]\d*$/;

function parseStampValue(value: unknown): InputStamp | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }

    const raw = value as {
        fromLen?: unknown;
        ref?: unknown;
        refStart?: unknown;
        refLen?: unknown;
    };

    if (
        typeof raw.fromLen !== "number" ||
        !Number.isSafeInteger(raw.fromLen) ||
        raw.fromLen < 0 ||
        typeof raw.refLen !== "number" ||
        !Number.isSafeInteger(raw.refLen) ||
        raw.refLen < 0
    ) {
        return undefined;
    }

    if (raw.ref !== undefined && (typeof raw.ref !== "string" || !VALID_REF.test(raw.ref))) {
        return undefined;
    }

    if (
        raw.refStart !== undefined &&
        (typeof raw.refStart !== "number" ||
            !Number.isSafeInteger(raw.refStart) ||
            raw.refStart < 0)
    ) {
        return undefined;
    }

    return {
        fromLen: raw.fromLen,
        ...(raw.ref === undefined ? {} : { ref: raw.ref }),
        ...(raw.refStart === undefined ? {} : { refStart: raw.refStart }),
        refLen: raw.refLen,
    };
}

/**
 * Reads authoritative `InputStamp` metadata from a stored `EntryRecord`, an `InputEntry`, or a
 * validated `entry.data` object. Returns `undefined` for legacy unstamped entries.
 */
export function readInputStamp(entryOrData: unknown): InputStamp | undefined {
    if (typeof entryOrData !== "object" || entryOrData === null) {
        return undefined;
    }

    const record = entryOrData as { kind?: unknown; data?: unknown; stamp?: unknown };

    if ("kind" in record) {
        if (record.kind !== STAMPED_INPUT && record.kind !== UPLOAD_INPUT) {
            return undefined;
        }

        if (typeof record.data !== "object" || record.data === null) {
            return undefined;
        }

        return parseStampValue((record.data as { stamp?: unknown }).stamp);
    }

    return parseStampValue(record.stamp);
}

/** Attaches authoritative `InputStamp` metadata onto an input entry while preserving `UPLOAD_INPUT` and existing fields. */
export function attachInputStamp<
    E extends { readonly kind: string; readonly data?: unknown } | undefined,
>(entry: E, stamp: InputStamp): { kind: string; data: Record<string, unknown> } {
    const existing =
        typeof entry?.data === "object" && entry.data !== null
            ? (entry.data as Record<string, unknown>)
            : {};

    if (entry?.kind === UPLOAD_INPUT) {
        return {
            kind: UPLOAD_INPUT,
            data: { ...existing, stamp },
        };
    }

    return {
        kind: STAMPED_INPUT,
        data: { ...existing, stamp },
    };
}

const VALID_CARD_KINDS = new Set(["handoff", "followUp", "helper"]);
const VALID_SENDER_KINDS = new Set(["linked", "pip", "subagent", "antigravity"]);
const VALID_CARD_ROLES = new Set(["owner", "guest"]);
const VALID_CARD_CHANNELS = new Set(["web", "relay", "schedule", "watch", "webhook"]);

function parseDelegationCardRequest(value: unknown): DelegationCardRequest | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }

    const raw = value as Record<string, unknown>;

    if (
        typeof raw.ref !== "string" ||
        typeof raw.from !== "string" ||
        typeof raw.role !== "string" ||
        !VALID_CARD_ROLES.has(raw.role) ||
        typeof raw.channel !== "string" ||
        !VALID_CARD_CHANNELS.has(raw.channel) ||
        typeof raw.at !== "number" ||
        !Number.isFinite(raw.at) ||
        typeof raw.text !== "string" ||
        typeof raw.attachmentCount !== "number" ||
        !Number.isSafeInteger(raw.attachmentCount) ||
        raw.attachmentCount < 0
    ) {
        return undefined;
    }

    return {
        ref: raw.ref,
        from: raw.from,
        role: raw.role as DelegationCardRequest["role"],
        channel: raw.channel as DelegationCardRequest["channel"],
        ...(typeof raw.connector === "string" ? { connector: raw.connector } : {}),
        at: raw.at,
        text: raw.text,
        attachmentCount: raw.attachmentCount,
        ...(raw.cut === true ? { cut: true } : {}),
        ...(raw.expanded === true ? { expanded: true } : {}),
        ...(raw.redacted === true ? { redacted: true } : {}),
        ...(raw.trimmed === true ? { trimmed: true } : {}),
        ...(raw.normalized === true ? { normalized: true } : {}),
        ...(raw.omittedContext === true ? { omittedContext: true } : {}),
    };
}

function parseDelegationCardPlan(value: unknown): DelegationCardPlan | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }

    const raw = value as Record<string, unknown>;

    if (
        typeof raw.id !== "string" ||
        typeof raw.slot !== "string" ||
        typeof raw.index !== "string" ||
        typeof raw.approvedBy !== "string" ||
        typeof raw.summary !== "string" ||
        typeof raw.title !== "string"
    ) {
        return undefined;
    }

    const via = raw.via === "web" || raw.via === "relay" ? raw.via : undefined;

    return {
        id: raw.id,
        slot: raw.slot,
        index: raw.index,
        approvedBy: raw.approvedBy,
        ...(via === undefined ? {} : { via }),
        summary: raw.summary,
        title: raw.title,
    };
}

function parseDelegationCard(value: unknown): DelegationCardData | undefined {
    if (typeof value !== "object" || value === null) {
        return undefined;
    }

    const raw = value as Record<string, unknown>;
    const sender = raw.sender as Record<string, unknown> | undefined;

    if (
        typeof raw.kind !== "string" ||
        !VALID_CARD_KINDS.has(raw.kind) ||
        typeof sender !== "object" ||
        sender === null ||
        typeof sender.kind !== "string" ||
        !VALID_SENDER_KINDS.has(sender.kind) ||
        !Array.isArray(raw.requests)
    ) {
        return undefined;
    }

    const requests: DelegationCardRequest[] = [];

    for (const item of raw.requests) {
        const parsed = parseDelegationCardRequest(item);

        if (parsed === undefined) {
            return undefined;
        }

        requests.push(parsed);
    }

    const plan = raw.plan === undefined ? undefined : parseDelegationCardPlan(raw.plan);

    return {
        kind: raw.kind as DelegationCardData["kind"],
        sender: {
            kind: sender.kind as DelegationCardData["sender"]["kind"],
            ...(typeof sender.address === "string" ? { address: sender.address } : {}),
            ...(typeof sender.name === "string" ? { name: sender.name } : {}),
        },
        requests,
        ...(typeof raw.notes === "string" ? { notes: raw.notes } : {}),
        ...(typeof raw.task === "string" ? { task: raw.task } : {}),
        ...(plan === undefined ? {} : { plan }),
        ...(typeof raw.stageHandoff === "string" ? { stageHandoff: raw.stageHandoff } : {}),
        ...(typeof raw.omittedGuestCount === "number" && raw.omittedGuestCount > 0
            ? { omittedGuestCount: raw.omittedGuestCount }
            : {}),
        ...(typeof raw.omittedInheritedCount === "number" && raw.omittedInheritedCount > 0
            ? { omittedInheritedCount: raw.omittedInheritedCount }
            : {}),
        ...(typeof raw.omittedInheritedChars === "number" && raw.omittedInheritedChars > 0
            ? { omittedInheritedChars: raw.omittedInheritedChars }
            : {}),
        ...(typeof raw.omittedContextCount === "number" && raw.omittedContextCount > 0
            ? { omittedContextCount: raw.omittedContextCount }
            : {}),
        ...(typeof raw.omittedContextChars === "number" && raw.omittedContextChars > 0
            ? { omittedContextChars: raw.omittedContextChars }
            : {}),
        ...(typeof raw.droppedActiveCount === "number" && raw.droppedActiveCount > 0
            ? { droppedActiveCount: raw.droppedActiveCount }
            : {}),
    };
}

/** Reads server-authored `DelegationCardData` from a trusted `STAMPED_INPUT` / `UPLOAD_INPUT` entry. */
export function readDelegationCard(entryOrData: unknown): DelegationCardData | undefined {
    if (typeof entryOrData !== "object" || entryOrData === null) {
        return undefined;
    }

    const record = entryOrData as { kind?: unknown; data?: unknown; delegation?: unknown };

    if ("kind" in record) {
        if (record.kind !== STAMPED_INPUT && record.kind !== UPLOAD_INPUT) {
            return undefined;
        }

        if (typeof record.data !== "object" || record.data === null) {
            return undefined;
        }

        return parseDelegationCard((record.data as { delegation?: unknown }).delegation);
    }

    return parseDelegationCard(record.delegation);
}

/** Attaches server-authored `DelegationCardData` onto an input entry while preserving `UPLOAD_INPUT` and `stamp`. */
export function attachDelegationCard<
    E extends { readonly kind: string; readonly data?: unknown } | undefined,
>(entry: E, delegation: DelegationCardData): { kind: string; data: Record<string, unknown> } {
    const existing =
        typeof entry?.data === "object" && entry.data !== null
            ? (entry.data as Record<string, unknown>)
            : {};

    if (entry?.kind === UPLOAD_INPUT) {
        return {
            kind: UPLOAD_INPUT,
            data: { ...existing, delegation },
        };
    }

    return {
        kind: STAMPED_INPUT,
        data: { ...existing, delegation },
    };
}

/** The speaker prefix Pi Pocket adds to messages when several people share the server. */
export const FROM_PREFIX = /^\[from: ([^\]\n]{1,60})\] /;

/** The message ref prefix Pi Pocket adds to authoritative human messages. */
export const REF_PREFIX = /^\[ref: (m\d+)\] /;

/**
 * Extracts and strips Pi Pocket's leading server-added `[from: …] ` and `[ref: mN] ` prefixes.
 *
 * When authoritative `stamp` metadata is provided, strips ONLY the exact recorded server header
 * bounds (`fromLen` and `[ref: <stamp.ref>] ` of length `refLen`), leaving any literal `[from: …]`
 * or `[ref: m99]` written by the person intact.
 *
 * When `stamp` is absent (legacy unstamped entry), `[ref: mN] ` is NEVER stripped by regex so
 * literal user text starting with `[ref: m99] …` stays intact; `FROM_PREFIX` is stripped only when
 * `stripFrom !== false`.
 */
export function extractUserHeader(
    text: string,
    options?: { stripFrom?: boolean; stamp?: InputStamp },
): { from?: string; ref?: string; text: string } {
    const stamp = options?.stamp;

    if (stamp !== undefined) {
        let cursor = 0;
        let from: string | undefined;
        let ref: string | undefined;

        if (stamp.fromLen > 0 && text.length >= stamp.fromLen) {
            const head = text.slice(0, stamp.fromLen);
            const matched = FROM_PREFIX.exec(head);

            if (matched !== null && matched[0].length === stamp.fromLen) {
                from = matched[1]!;
                cursor = stamp.fromLen;
            }
        }

        if (stamp.ref !== undefined && stamp.refLen > 0) {
            if (stamp.refStart !== undefined) {
                const start = stamp.refStart;
                const end = start + stamp.refLen;
                const span = text.slice(start, end);
                const token = `[ref: ${stamp.ref}]`;

                if (
                    start >= cursor &&
                    end <= text.length &&
                    (span === ` ${token}` || span === token || span === `${token} `)
                ) {
                    ref = stamp.ref;

                    return {
                        ...(from === undefined ? {} : { from }),
                        ref,
                        text: `${text.slice(cursor, start)}${text.slice(end)}`,
                    };
                }
            } else {
                const expected = `[ref: ${stamp.ref}] `;

                if (expected.length === stamp.refLen && text.startsWith(expected, cursor)) {
                    ref = stamp.ref;
                    cursor += expected.length;
                }
            }
        }

        return {
            ...(from === undefined ? {} : { from }),
            ...(ref === undefined ? {} : { ref }),
            text: text.slice(cursor),
        };
    }

    if (options?.stripFrom === false) {
        return { text };
    }

    const matched = FROM_PREFIX.exec(text);

    if (matched === null) {
        return { text };
    }

    return { from: matched[1]!, text: text.slice(matched[0].length) };
}

/**
 * Strips Pi Pocket's leading server-added `[from: …] ` and `[ref: mN] ` prefixes from stored user
 * text. Requires authoritative `stamp` metadata to strip `[ref: mN] `; unstamped text starting
 * with `[ref: m99] ` is preserved verbatim.
 */
export function stripUserPrefixes(
    text: string,
    options?: { stripFrom?: boolean; stamp?: InputStamp },
): string {
    return extractUserHeader(text, options).text;
}

/** What separates a message from the list of files attached to it. The web app splits messages on it too. */
export const ATTACHMENTS_HEADING = "\n\nAttached files (saved on the server):\n";

/**
 * A message shown to people (its speaker taken off) in two: what they wrote, and the list of attached files if any. One
 * of files alone sent before 0.14.0 has the heading without the blank line before it.
 */
export function splitAttachments(text: string): [written: string, files: string | undefined] {
    const whole = text.startsWith(ATTACHMENTS_HEADING.trimStart()) ? `\n\n${text}` : text;
    const [written = "", files] = whole.split(ATTACHMENTS_HEADING);

    return [written, files];
}

/** The entry kind of a command someone ran. */
export const SHELL_ENTRY = "pocket.shell";

/**
 * The entry kind that ends a session continued from Pi in the terminal: what comes before it is Pi's. It gives the model
 * nothing; it carries the context edits Pi had made to that history.
 */
export const FROM_PI_ENTRY = "pocket.from-pi";

/** What that entry holds: the Pi session's id, its title, and its file. */
export type FromPiData = { session: string; title: string; file: string };
/** The entry kind of an extension command's card: text for the people here, never in Pi's context. */
export const COMMAND_ENTRY = "pocket.extension-command";

export type CommandData = {
    command: string;
    by: string;
    name: string;
    output: string;
    taskId: number;
    /** Only the end of a longer output is kept. */
    clipped?: boolean;
};

/** What a command's entry holds. */
export type ShellData = {
    command: string;
    by: string;
    name: string;
    /** Pi sees this command and its output. */
    context: boolean;
    output: string;
    /** Absent when the command did not get to exit. */
    code?: number;
    status: "done" | "timeout" | "failed" | "interrupted" | "stopped";
    /** The output was longer: this is its end. */
    clipped?: boolean;
    taskId: number;
};
