/**
 * The relay's connector API: what a connector (built in, or from a drop-in through `web.use("pocket-relay")`) gives,
 * and what the relay gives it. Import from pi-pocket/api/relay (docs/extensions/relay.md).
 */
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi, Tx } from "@earendil-works/pi-durable";
import type { Web, WebRequest } from "pi-pocket";

/** A field the owner fills in for one connector of this kind. A `secret` field never leaves the server. */
export interface RelayField {
    /** Letters, digits, and _, starting with a letter. */
    name: string;
    label: string;
    type: "text" | "secret" | "number" | "boolean" | "choice" | "textarea";
    description?: string;
    placeholder?: string;
    default?: string | number | boolean;
    required?: boolean;
    /** A secret of headers, one `Name: value` on each line: the form shows a masked text area. */
    multiline?: boolean;
    min?: number;
    max?: number;
    choices?: { value: string; label: string }[];
}

export type RelayValues = Readonly<Record<string, string | number | boolean | undefined>>;

/** A source's attribution. Only a connector with `authenticatedAuthors` identifies an account. */
export interface RelayAuthor {
    id: string;
    name: string;
    /** A bot or a service's own post: the relay drops these, so it never hears itself. */
    bot?: boolean;
}

/** Names and feed keys identify no account, even when they match a configured owner ID. */
export function authenticatedAccount(
    connector: RelayConnector,
    author: RelayAuthor,
): string | undefined {
    return connector.authenticatedAuthors === true &&
        author.bot !== true &&
        typeof author.id === "string" &&
        author.id.trim() !== ""
        ? author.id
        : undefined;
}

export function isOwnerAccount(ownerIds: readonly string[], account?: string): boolean {
    return account !== undefined && ownerIds.includes(account);
}

/** One thing that came: a chat message, a feed's item, an API's record. */
export interface RelayEvent {
    /** Unique in this connector, and the same when it comes again: the relay delivers each id once. */
    id: string;
    text: string;
    author: RelayAuthor;
    /** Where it came (a channel, a chat, a room): a reply goes there. */
    channel?: string;
    /** The channel's name, for Pi to read. */
    channelName?: string;
    /** A thread a reply goes into, when the service has threads. */
    thread?: string;
    /** It names the connector's own account (a mention), or it came in a direct message. */
    mentioned?: boolean;
    /**
     * The id of the message it answers, when the service says so (`RelayEvent.id` of that message, or the service's own
     * id for it): a reply to a card Pi showed then goes to that card. Since 0.31.0.
     */
    replyTo?: string;
    /** A link to it, when it has one. */
    url?: string;
    /** When it was sent, in ms since 1970. */
    at?: number;
    /** Attachments as one-line descriptions (a name, a type, a size): never their content. */
    attachments?: string[];
    /**
     * Attachments Pi can fetch (`relay_fetch`), when the connector has `fetch`: the relay lists them by number, and
     * keeps `ref` on the server only.
     */
    files?: RelayFile[];
}

/** An attachment that came. `ref` is the connector's own (a URL, a file id): Pi never sees it. */
export interface RelayFile {
    name: string;
    type?: string;
    size?: number;
    ref: string;
}

/** A file Pi sends with a reply: the relay reads it from the session's folder, and checks the caps first. */
export interface RelayOutFile {
    name: string;
    type: string;
    data: Uint8Array;
}

/** What a connector's code gets while it runs. */
export interface RelayContext {
    /** The connector's fields, secrets too, as the owner set them. */
    readonly values: RelayValues;
    /** What it saved last (`save`), across reloads and restarts: a cursor, a sequence. Empty at first. */
    readonly state: Readonly<Record<string, unknown>>;
    /** Keep `state` (JSON, 64 KB at most) for the next run. Replaces what was saved. */
    save(state: Record<string, unknown>): void;
    /**
     * Hand events to the relay. When the promise resolves, they are stored and will reach the session (unless a
     * filter drops them): save a cursor after it. It rejects only when the relay stops.
     */
    emit(events: readonly RelayEvent[]): Promise<void>;
    /** Aborted when the connector stops: disabled, edited, removed, or its module reloads. */
    readonly signal: AbortSignal;
    /** One short line in the connector's status (connected, resuming, …). No secrets. */
    status(text: string): void;
    /** A line in the server's log, with the connector's name. No secrets. */
    log(text: string): void;
    /** Wait `ms`, or less when the connector stops. */
    sleep(ms: number): Promise<void>;
}

/** What a reply sends: Pi's text, and where it goes. */
export interface RelayReceipt {
    id?: string;
    /** The chat destination of a complete, untruncated card delivery. Omit it if not confirmed. */
    channel?: string;
    thread?: string;
}

export interface RelayReply {
    text: string;
    /** A card or its echo: do not truncate, and confirm its destination after the whole send succeeds. */
    confirmDestination?: boolean;
    /** The event it answers, when Pi named one: its channel and thread are the reply's. */
    to?: RelayEvent;
    /** Where it goes: the event's channel, else the connector's default. */
    channel?: string;
    thread?: string;
    /** The same for a call that runs again: a connector that can, sends it once (a Discord nonce, say). */
    key: string;
    /** Files to send with it, only when the connector has `files`. */
    files?: RelayOutFile[];
}

/** A connector: a kind of connection that the owner can add as many of as they want. */
export interface RelayConnector {
    /** Lowercase letters, digits, and `-`: `discord`, `my-service`. Unique among connectors. */
    kind: string;
    label: string;
    description?: string;
    fields: readonly RelayField[];
    /** It can tell mentions (`RelayEvent.mentioned`): the owner can then take only those. */
    mentions?: boolean;
    /** Every non-bot author.id is a stable account ID authenticated by the configured service. */
    authenticatedAuthors?: true;
    /**
     * poll: `poll` is called every `interval` seconds (the owner's `interval` field when the connector has one).
     * stream: `run` keeps a connection; the relay calls it again, with backoff, when it ends or throws.
     */
    shape: "poll" | "stream";
    /** Seconds between polls when the owner did not set one. Default 60; 10 at least. */
    interval?: number;
    /** Check the fields before they are saved: return a problem in words for the owner, or nothing. */
    check?(values: RelayValues): string | undefined;
    poll?(context: RelayContext): Promise<void>;
    run?(context: RelayContext): Promise<void>;
    /**
     * The service sends a reply once for its key (Discord's nonce, Matrix's transaction id): after a restart cut off a
     * send, the relay sends it again. Without it, the relay does not, so a reply is never shown twice.
     */
    idempotentReply?: boolean;
    /**
     * false: its items do not come from people (a feed's), so only the connector's limit applies, not the author's. The
     * name of one of its fields: the author's limit applies only when that field has a value (or a default).
     */
    authorLimit?: false | string;
    /** It sends files with a reply: `max` files of `maxBytes` each at most. Without it, a reply with files is refused. */
    files?: { max: number; maxBytes: number };
    /**
     * Download one attachment of an event it emitted (`RelayEvent.files`), `maxBytes` at most: Pi gets it as a file in
     * its session's folder. Without it, attachments are only described.
     */
    fetch?(
        context: Pick<RelayContext, "values" | "signal" | "log">,
        file: RelayFile,
        maxBytes: number,
    ): Promise<{ data: Uint8Array; type?: string }>;
    /** Send a reply. Without it, the connector only listens. Returns the id the service gave it, if any. */
    reply?(
        context: Pick<RelayContext, "values" | "signal" | "log">,
        reply: RelayReply,
    ): Promise<RelayReceipt | void>;
}

/**
 * An error a connector throws to say how long to wait: `retryAfter` ms (a rate limit), or `fatal` (a bad token: the
 * connector stops until the owner edits it). Any other error backs off, longer each time.
 */
export class RelayError extends Error {
    readonly retryAfter: number | undefined;
    readonly fatal: boolean;

    constructor(message: string, options: { retryAfter?: number; fatal?: boolean } = {}) {
        super(message);
        this.retryAfter = options.retryAfter;
        this.fatal = options.fatal === true;
    }
}

/** A `RelayError`, or an error with the same fields from a drop-in that has its own class. */
export function relayErrorOf(error: unknown): { retryAfter?: number; fatal: boolean } {
    if (error === null || typeof error !== "object") {
        return { fatal: false };
    }

    const { retryAfter, fatal } = error as { retryAfter?: unknown; fatal?: unknown };

    return {
        ...(typeof retryAfter === "number" && Number.isFinite(retryAfter) ? { retryAfter } : {}),
        fatal: fatal === true,
    };
}

/**
 * One reply an outbound hook screens, before it leaves: the connector it goes through, where, and the text as it
 * will be sent. Never a secret of the connector's fields.
 */
export interface RelayOutboundEvent {
    /** The connector's name and kind, as the reply's tool names them. */
    connector: string;
    kind: string;
    /** Where it goes (the event's channel), when the reply answers one. */
    channel?: string;
    /** The reply's text, as it will be sent. */
    text: string;
    /** Files it sends, by name only: never their content. */
    files: readonly { name: string }[];
}

/** What an outbound hook says about one reply about to leave: send it, or hold it back. */
export type RelayOutboundVerdict = "send" | "block";

/**
 * Screens one reply before it leaves, the path the `relay_reply` tool takes. `"send"` sends it as it is; `"block"`
 * holds it back, with one line in the server's log and an error to the tool's caller, so the agent knows its reply was
 * held and nothing went out. Failures and timeouts send as if no hook was set: the relay caps one call at ten seconds.
 */
export type RelayOutbound = (
    event: RelayOutboundEvent,
) => Promise<RelayOutboundVerdict> | RelayOutboundVerdict;

/**
 * One delivery a triage hook screens, before it reaches the session: the connector it came through, who wrote it,
 * and the message as it will go. Never a secret of the connector's fields.
 */
export interface RelayTriageEvent {
    /** The connector's name and kind, as the delivery shows them. */
    connector: string;
    kind: string;
    author: { name: string; id: string };
    /** Where it came (a channel, a chat, a room). */
    channel?: string;
    /** The message's text, as it will be delivered. */
    text: string;
    /** Its attachments, by name and type: never their content. */
    files: readonly { name: string; type: string }[];
}

/** What a triage hook says about one delivery: send it as it is, drop it, or send it with one label line. */
export type RelayTriageVerdict = "deliver" | "drop" | { label: string };

/**
 * Screens one delivery from a sender the owner did not mark as trusted, before it reaches the session. `"deliver"`
 * sends it as it is; `"drop"` drops it with one line in the connector's status; `{ label }` sends it with a
 * `Triage: <label>` line first inside the fence, so the model knows what arrived. Failures and timeouts deliver as
 * is: never hold a delivery back on a hook's account, and never hang (the relay caps one call at ten seconds).
 */
export type RelayTriage = (
    event: RelayTriageEvent,
) => Promise<RelayTriageVerdict> | RelayTriageVerdict;

/** The service `pocket-relay` offers to modules through `web.provide` (api 3). */
export interface RelayService {
    /** The service's version: 3 adds `outbound` to 2's `triage`. */
    api: number;
    /** Add a kind of connector. The return removes it again. */
    register: (connector: RelayConnector) => () => void;
    /**
     * Set the hook that screens each delivery from a sender the owner did not mark (api 2). The last set wins; the
     * return unsets it, and the hook goes with the relay when its module reloads.
     */
    triage: (hook: RelayTriage) => () => void;
    /**
     * Set the hook that screens each reply before it leaves, the path the `relay_reply` tool takes (api 3). The last
     * set wins; the return unsets it, and the hook goes with the relay when its module reloads.
     */
    outbound: (hook: RelayOutbound) => () => void;
}

type StatusState =
    "off" | "starting" | "running" | "waiting" | "failed" | "stopped" | "no-connector";

export interface RelayStatus {
    state: StatusState;
    text?: string;
    lastError?: string;
    lastErrorAt?: number;
    lastEventAt?: number;
    delivered: number;
    dropped: number;
    pending: number;
}

/** A scheduler can control retry and connection timing without access to credentials, cursors, or pending events. */
export interface RelayConnection {
    readonly signal: AbortSignal;
    readonly shape: "poll" | "stream";
    readonly interval: number;
    /** Connect once. The server handles credentials, errors, and fatal stops. */
    connect(): Promise<"ok" | "stopped" | { retryAfter?: number }>;
    sleep(ms: number): Promise<void>;
    waiting(ms: number): void;
}

export interface RelayPolicy {
    run(connection: RelayConnection): Promise<void>;
    instructions(name: string, instructions: string, canReply: boolean): string;
}

/** A connector form. The server obtains the author and applies secret retention itself. */
export interface RelayDraft {
    kind: string;
    name: string;
    enabled: boolean;
    target: number;
    instructions: string;
    ownerIds: string[];
    mentionOnly: boolean;
    perHour: number;
    perAuthor: number;
    values: Record<string, unknown>;
}

export interface RelayView extends RelayDraft {
    id: string;
    createdAt: number;
    updatedAt: number;
    values: Record<string, string | number | boolean>;
    secrets: Record<string, boolean>;
    status: RelayStatus;
}

/** A conversation tool sees no connector, secret, service event ID, attachment reference, or other session. */
export interface RelayRoute {
    readonly name: string;
    readonly heard: boolean;
    readonly current: boolean;
    reply(input: { text: string; surface?: string; files?: string[] }): Promise<string>;
    fetch(attachment: number): Promise<{ path: string; type: string; bytes: number }>;
}

/** A module's own relay. Publish only the connector and screening service to peers, not this handle. */
export interface RelaySession extends Omit<RelayService, "api"> {
    list(request: WebRequest): Promise<RelayView[]>;
    create(request: WebRequest, draft: RelayDraft): Promise<RelayView>;
    update(request: WebRequest, id: string, draft: RelayDraft): Promise<RelayView>;
    remove(request: WebRequest, id: string): Promise<boolean>;
    /** Names and labels only, for a conversation's guide. */
    boundTo(target: ConversationId): { name: string; label: string }[];
    /** Bind a reply or a fetch to the active tool call, its actual session and an optional incoming event reference. */
    forTool(api: ToolExecutionApi, context: Context, event?: string): Promise<RelayRoute[]>;
}

/** Evidence for one live tool. Recheck after the last await, before changing data or returning it. */
export type OwnerInput =
    | { readonly source: "local"; check(): void }
    | { readonly source: "relay"; readonly key: string; check(): void };

export interface RelayApi {
    /**
     * Classify a private owner tool's current inputs inside its commit. For an authenticated relay input require
     * a connector kind and a request pattern, applied only to the sender's text. Not authority to send or read.
     * @since 1.0.0
     * @experimental
     */
    ownerInput(
        tx: Tx,
        api: ToolExecutionApi,
        request: { kind: string; pattern: RegExp },
    ): Promise<OwnerInput | undefined>;
    /** Once per registered Web. Replaces no peer's data; stops on module disposal. */
    open(
        web: Web,
        policy: RelayPolicy,
        status: (id: string, status: RelayStatus) => void,
    ): RelaySession;
}
