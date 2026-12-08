import type { Context } from "@earendil-works/chord/context";
import { awaitWithContext } from "@earendil-works/chord/context";
import type { ProviderConfig, Skill } from "@earendil-works/pi-coding-agent";
import type { Api, ClassifierAnswer, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
    CompactionResult,
    ConversationId,
    DocumentReader,
    Extension,
    ModelRef,
    TaskId,
    Tx,
} from "@earendil-works/pi-durable";
import type { Browsers } from "./browser.ts";
import type { PeerSandboxProvisioner } from "./extensions/gondolin/peer-sandbox.ts";
import type { ClassifyRequest } from "./classify.ts";
import type { Delegation } from "./delegation-service.ts";
import type { Gallery } from "./gallery.ts";
import type { Role, User } from "./config.ts";
import type { Goals } from "./goals.ts";
import type { VerifiedRelayAuthority } from "./inbox.ts";
import type { LancetGuard } from "./lancet.ts";
import type { Memory } from "./memory.ts";
import type { Pip } from "./pip.ts";
import type { PeerAgentReadListResult, PeerAgentReadSessionResult } from "./peers/agent-read.ts";
import type {
    PeerAgentArchiveResult,
    PeerAgentSendResult,
    PeerAgentStartResult,
    PeerAgentStopResult,
    PeerOwnedWorkerListItem,
} from "./peers/agent-sessions.ts";
import type { PipCompaction } from "./pip-compact.ts";
import type { Schedules } from "./schedules.ts";
import type { SessionCleanup } from "./session-cleanup.ts";
import type { BackgroundTasks } from "./background.ts";
import type { JobSupervision } from "./job-supervision.ts";
import type { Updates } from "./updates.ts";
import type { RepoWatches } from "./repo-watches.ts";
import type { Watches } from "./watches.ts";
import type { FetchPublic } from "./public-fetch.ts";
import type { BrowserControl } from "./browser/page.ts";
import type { CommandEnvProvider, HiddenValue } from "./hidden.ts";
import type { TurnAnnotator } from "./turn-notes.ts";
import type { AppEventName, AppEvents } from "./app-events.ts";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { SettingField, SettingValue } from "./extension-settings.ts";
import type { PeerRequestOp, PeerRequestRole } from "./requests.ts";
import type { WorkspaceAccess, WorkspaceWriteCapabilities } from "./workspace-access.ts";
import type { ApprovalTransition, PendingApprovalsApi } from "./pending-approvals.ts";
import type { SurfaceComponentSpec } from "./surfaces/components.ts";
import type { SurfacesRelayApi } from "./surfaces/relay.ts";

export type { SettingField, SettingValue } from "./extension-settings.ts";

export type { AppEventName, AppEvents } from "./app-events.ts";

export type { BrowserControl } from "./browser/page.ts";
export type { CommandEnvProvider, CommandRun, HiddenValue } from "./hidden.ts";

/** A session linked to another, as `host.linkedSessions.list` gives it to the session that asks. */
export interface LinkedSession {
    /** What the asking session calls it: an address of its own, never the session's id. */
    address: string;
    /** Only when everyone who sees the asking session sees this one too. */
    title?: string;
    cwd?: string;
    busy?: boolean;
    archived?: boolean;
    /**
     * Why its last run failed, the same short line the session list shows, only while that failure stands and only when
     * everyone who sees the asking session sees this one too. A later run clears it.
     */
    failed?: string;
    /** Why its last run was stopped, while it is idle after it, when Pi Pocket knows. Since 0.33.0, as below. */
    stopped?: NonNullable<AppEvents["run.ended"]["stop"]>;
    /** It waits for a person: an approval or a question. */
    waiting?: true;
    /** How many messages wait in its queue. */
    queued?: number;
    /** How many background jobs run there now. */
    jobs?: number;
    /** While it works: when its run started. */
    since?: number;
    /** While it works: what it waits on now, in words ("its bash call", "its model"). */
    doing?: string;
}

/** A linked session at work, as a stall watch sees it (`LinkedSessionsApi.activity`). */
export interface LinkedActivity {
    address: string;
    /** Changes while it makes any progress: a new message, a call, output, its answer as it streams. */
    progress: string;
    /** Its last tool calls and the tail of its output, trimmed, for a stall verdict to read. */
    recent?: { calls: { tool: string; arguments: string }[]; output?: string };
    /** When its newest message came. */
    at?: number;
    /** What it waits on, in words: "its bash call", "its model". */
    waiting: string;
    /** The call it waits on, when one runs. */
    callId?: string;
    /** Else its run's task now: a stop of the run (`stopCall` with no `callId`) names it. Since 0.33.0. */
    run?: number;
    /** The `timeout` that call gave itself, in ms: it runs until then. */
    timeoutMs?: number;
    /** It waits for a person to allow a call, or for a provider's limit: no stall, and its quiet time starts after. */
    paused?: true;
}

/**
 * Sessions that a session starts and messages (`linked-sessions.ts`). Each acts as the person Pi works for in `source`,
 * with their checks; a call made again with the same `key` acts once, and returns what the first did.
 */
export interface LinkedSessionsApi {
    /**
     * Start a session linked to `source`, in `cwd` or its folder, with a copy of its agent settings but not its history,
     * and send it `message` as its first message. `model` is `provider/modelId`; `thinking` any level; one the model lacks becomes its nearest lower one, else its lowest.
     * With `worktree` (since 0.33.0), it works in a git worktree of its own made from that folder, as a person's
     * worktree session does, and the result names it.
     */
    start(
        source: ConversationId,
        request: {
            title?: string;
            message?: string;
            request?: readonly string[];
            notes?: string;
            plan?: string;
            slot?: string;
            handoff?: string;
            model?: string;
            thinking?: string;
            cwd?: string;
            worktree?: boolean;
        },
        key: string,
        signal?: AbortSignal,
    ): Promise<{
        session: ConversationId;
        address: string;
        answers?: boolean;
        worktree?: { path: string; branch: string };
        delegation?: Record<string, unknown>;
    }>;
    /**
     * Send `message` to the linked session at address `to`: at its next pause, or with `steer: false` after its run.
     * `answers` says whether its final answer comes back to the source by itself (the source started it, and did not
     * turn its answers off with `reports`); otherwise the message asks it to reply when an answer is needed. `busy`
     * says whether it was at work, and `queued` how many messages wait before this one (since 0.33.0).
     */
    send(
        source: ConversationId,
        request: {
            to: string;
            message?: string;
            request?: readonly string[];
            notes?: string;
            steer?: boolean;
            interrupt?: boolean;
        },
        key: string,
    ): Promise<{
        answers?: boolean;
        busy?: boolean;
        queued?: number;
        delegation?: Record<string, unknown>;
    }>;
    /**
     * Stop the run of the linked session at address `to`, as the session that started it (no other may), with an
     * optional `reason`. Messages that agents queued there are withdrawn (`withdrawn` counts them); people's own are
     * held. Its background jobs stop too (`jobs`), unless `keepJobs`. No run-end report follows. Idle stops only jobs.
     * Returns whether it was working. Since 0.33.0: lead only, no plan, turn, or spend check, `reason`, `keepJobs`,
     * `withdrawn`, and `jobs`.
     */
    stop(
        source: ConversationId,
        request: { to: string; reason?: string; keepJobs?: boolean },
        key: string,
    ): Promise<{ busy: boolean; withdrawn?: number; jobs?: { id: string; command: string }[] }>;
    /**
     * Archive the linked session at address `to`, or bring it back when `archived` is false. Returns whether it is
     * archived now, and how many of its repeating schedules keep running. Since 0.33.0, only the session that started it
     * may.
     */
    archive(
        source: ConversationId,
        request: { to: string; archived?: boolean },
        key: string,
    ): Promise<{ archived: boolean; repeating: number }>;
    /**
     * Set whether `source`, as a lead, takes the run-end answers of the sessions it started (`take`, the default true).
     * Returns the state now.
     */
    reports(
        source: ConversationId,
        request: { take: boolean },
        key: string,
    ): Promise<{ take: boolean }>;
    /** The sessions linked to `source`, at any distance, that the person Pi works for there sees. */
    list(source: ConversationId): Promise<LinkedSession[]>;
    /** List remote ordinary sessions on an unambiguously named paired peer machine (read-only). */
    listPeer?(
        source: ConversationId,
        request: { on: string; limit?: number },
        signal?: AbortSignal,
    ): Promise<PeerAgentReadListResult>;
    /** List ONLY this source's durable owned remote proxy workers (never exposing other B sessions). */
    listPeerWorkers?(
        source: ConversationId,
        signal?: AbortSignal,
    ): Promise<readonly PeerOwnedWorkerListItem[]>;
    /** Read bounded projected remote session text using a source-context-bound handle or owned worker address. */
    readPeer?(
        source: ConversationId,
        request: { on?: string; to: string; from?: number; limit?: number },
        signal?: AbortSignal,
    ): Promise<PeerAgentReadSessionResult>;
    /** Start a bounded remote worker session on an approved paired peer machine. */
    startPeer?(
        source: ConversationId,
        request: {
            on: string;
            folder?: string;
            title?: string;
            message?: string;
            request?: readonly string[];
            notes?: string;
            plan?: string;
            slot?: string;
            handoff?: string;
            model?: string;
            thinking?: string;
            worktree?: boolean;
        },
        key: string,
        signal?: AbortSignal,
    ): Promise<PeerAgentStartResult & { readonly delegation?: Record<string, unknown> }>;
    /** Send a bounded message to an owned durable remote worker proxy. */
    sendPeer?(
        source: ConversationId,
        request: {
            on?: string;
            to: string;
            message?: string;
            request?: readonly string[];
            notes?: string;
            steer?: boolean;
        },
        key: string,
        signal?: AbortSignal,
    ): Promise<PeerAgentSendResult & { readonly delegation?: Record<string, unknown> }>;
    /** Stop an owned durable remote worker proxy (controlled-run Stop exception applies in plan mode). */
    stopPeer?(
        source: ConversationId,
        request: { on?: string; to: string },
        key: string,
        signal?: AbortSignal,
    ): Promise<PeerAgentStopResult>;
    /** Archive or restore an owned durable remote worker proxy. */
    archivePeer?(
        source: ConversationId,
        request: { on?: string; to: string; archived?: boolean },
        key: string,
        signal?: AbortSignal,
    ): Promise<PeerAgentArchiveResult>;
    /**
     * Note that `source` changed the file at `path` with `edit` or `write`, and get the other team member that changed
     * the same file in the last hour, once for each file and pair, by `source`'s address for it. Since 0.33.0.
     */
    changed?(
        source: ConversationId,
        path: string,
    ): Promise<{ address: string; title?: string; at: number } | undefined>;
    /**
     * Store the step `source` says it is at: one line (cut to 80 characters), and `eta`, the minutes left when it knows
     * them (0 to 1440). The session list carries it as `step` (`at`, and `eta` as a time). No message goes. Since 0.33.0.
     */
    step?(source: ConversationId, request: { text: string; eta?: number }): Promise<void>;
    /**
     * What `source` is in a team, for its prompt: `worker` when another session started it, `isolated` in a sandbox
     * (where `team` is refused), else `lead`. @experimental @since 0.33.0
     */
    role?(source: ConversationId): "lead" | "worker" | "isolated";
    /**
     * Read a bounded slice of a linked peer's finished assistant answer, without waking it.
     * Passing `report` (`r-<entryId>`) pins the read to that exact answer entry and flags `superseded`
     * if a newer finished answer exists. Requires the requester and every viewer of `source` to see the target.
     */
    read?(
        source: ConversationId,
        request: { to: string; report?: string; from?: number; limit?: number },
    ): Promise<{
        report?: string;
        text: string;
        total: number;
        from: number;
        end: number;
        more: boolean;
        superseded?: boolean;
    }>;
    /** The sessions `source` started and takes the answers of, while they are at work: for a stall watch. */
    activity?(source: ConversationId): Promise<LinkedActivity[]>;
    /**
     * Stop one stuck call of a session `source` leads; its run goes on. False when no such call runs. Since 0.33.0, with
     * no `callId` it stops the run itself while it is still the task `run`, and its lead hears that it made no
     * progress for `quiet`.
     */
    stopCall?(
        source: ConversationId,
        request: { to: string; callId?: string; run?: number; quiet?: string },
    ): Promise<boolean>;
    /** Call `start` with the lead each time a session it leads starts a run, whoever woke it: for a stall watch. */
    onLedRun?(
        start: (
            lead: ConversationId,
            api: { commit: <T>(change: (tx: Tx) => Promise<T>, context: Context) => Promise<T> },
            context: Context,
        ) => Promise<unknown>,
    ): () => void;
}

/**
 * Ordinary sessions that an extension starts (`extension-sessions.ts`). Each call acts as the person Pi works for in
 * `source`, with their checks. A call again with the same `key` returns the session the first made, and sends its
 * message once.
 */
export interface SessionsApi {
    /**
     * Start an ordinary session for the person Pi works for in `source`, like New session.
     *
     * @experimental In 0.28.
     */
    start(
        source: ConversationId,
        request: {
            title?: string;
            cwd?: string;
            model?: string;
            thinking?: string;
            message?: string;
        },
        key: string,
        signal?: AbortSignal,
    ): Promise<{ session: ConversationId }>;
}

/**
 * A session's compaction that an extension asks for (`extension-compaction.ts`), as the person Pi works for there, with
 * the checks of a person's compaction. One runs at a time, and a call repeated with its key acts once.
 */
export interface CompactionApi {
    /**
     * Start compacting the context of `source`, with `instructions` for its summary, or find the one that runs.
     *
     * @experimental @since 0.33.0
     */
    start(
        source: ConversationId,
        request: { instructions?: string },
        key: string,
    ): Promise<{ status: "started" | "running"; taskId: TaskId<CompactionResult> }>;
}

/** What `host.inbox.deliver` delivers. */
export interface InboxDelivery {
    /** The id of the person Pi works for on it: they must be able to steer in the session. */
    by: string;
    /** One short line: the message shows as `[via <via>]`. */
    via: string;
    /** What came, as text: core makes it safe between tags and cuts it to 8,000 characters. */
    payload: string;
    /** Delivers once: a delivery again with the same key, also after a restart, sends nothing. */
    key: string;
    /** The person's own instructions, first and outside the fence. Default: say what it is, and whether to act. */
    instructions?: string;
    /** The fence's tag: a lowercase word with `-`, such as `chat-message`. Default `outside-data`. */
    tag?: string;
    /** Attributes of the fence's opening tag, up to 8 (not `from` or `from-id`), each made one line without quotes. */
    attributes?: Readonly<Record<string, string>>;
    /**
     * Who sent it: the fence's `from` and `from-id`, inside it. Outside it, only `trusted`: the id is one the owner marked
     * (guidance to the model, not a boundary).
     */
    sender?: { name: string; id?: string; trusted?: boolean };
    /** A cap of messages an hour for one source (`bucket`), counted in memory across every caller; at most 600. */
    limit?: { bucket: string; perHour: number };
    /**
     * How the message lands: `steer` joins the run that is going at its next tool round, and `followUp` waits for its
     * end. Without one it is kept for Pi's next pause.
     */
    mode?: "steer" | "followUp";
}

/**
 * Outside data delivered to sessions (`inbox.ts`). Throws an error whose `status` says why it did not go: 400 a delivery
 * that cannot be right, 410 the session is gone or its person cannot see it, 503 PiP is off, 429 the bucket's limit,
 * 409 the session does not take messages now (try again later).
 */
export interface InboxApi {
    /** Deliver to `target`. `sent: false`: its key delivered it before. */
    deliver(target: ConversationId, delivery: InboxDelivery): Promise<{ sent: boolean }>;
    /** Internal: the relay rechecks its route inside the admission transaction. */
    deliverCurrent?(
        target: ConversationId,
        delivery: InboxDelivery,
        checkCurrent: () => void,
        authority?: VerifiedRelayAuthority,
    ): Promise<{ sent: boolean }>;
}

/** Human-facing linked sessions, bound to the signed-in person and source of one route request. */
export interface HumanLinkedSession extends LinkedSession {
    conversationId: ConversationId;
}

export interface HumanLinkedSessions {
    start(
        request: {
            title?: string;
            message: string;
            model?: string;
            thinking?: ModelThinkingLevel;
            cwd?: string;
        },
        key: string,
    ): Promise<{ session: ConversationId; address: string }>;
    list(): Promise<HumanLinkedSession[]>;
}

export interface ApprovalRequest {
    id: string;
    conversationId: ConversationId;
    taskId: TaskId;
    /** The model's tool call id, to show the decision on the call's card afterwards. */
    callId?: string;
    tool: string;
    subject: string;
    reason: string;
    score?: number;
    createdAt: number;
    /** Who Pi was working for when the call asked: set by `Approvals`, not by the asker. */
    requestedBy?: string;
    /** Only the owner can allow this call; anyone who can steer can still decline it. */
    ownerOnly?: boolean;
    /** Only the human owner can decide (allow or deny) this call (SSH Lancet Guard). */
    ownerOnlyDecision?: boolean;
    /**
     * A question for a person instead of a call to allow (`host.ask`): what the card asks, and its fields. Only the
     * person Pi works for answers it; anyone who can steer can decline it. Its values go to the asker, never here.
     */
    form?: AskForm;
}

/** What an ask's card shows (`ApprovalRequest.form`). */
export type AskForm = { title: string; text?: string; fields: AskField[]; submit: string };

/** The answer to an approval; an ask's also carries what the person typed, which no one else sees. */
export type ApprovalAnswer = { allow: boolean; by: string; values?: Record<string, string> };

/** An answer to pick on an ask's card (`AskField.choices`): a button with its label, and a line under it. */
export interface AskChoice {
    /** Up to 60 characters, one line: the value when it is chosen. */
    label: string;
    /** Up to 160 characters, one line. */
    description?: string;
}

/** One field of an ask's card. */
export interface AskField {
    /** The value's key in the answer: letters, digits, and _, starting with a letter. */
    name: string;
    /** What the card says above the field: up to 80 characters, or 300 for a field with `choices` (its question). */
    label: string;
    /** A short tag over the field, such as "Database": up to 12 characters. Since 0.27.0. */
    header?: string;
    /**
     * 2 to 4 answers to pick, with different labels, shown as buttons; the value is the label chosen. Since 0.27.0.
     * `secret` and `autocomplete` do not apply to such a field; `placeholder` is for its `other` text.
     */
    choices?: AskChoice[];
    /** With `choices`: one or more can be chosen, and the value is their labels, one per line. Since 0.27.0. */
    multiple?: boolean;
    /** With `choices`: the person can type an answer of their own instead, which is then the value. Since 0.27.0. */
    other?: boolean;
    /** A hidden input, as for a password. */
    secret?: boolean;
    /** What the field shows while empty. */
    placeholder?: string;
    /** A hint for the browser and the phone's keyboard: `username`, `current-password`, `one-time-code`, … */
    autocomplete?: string;
}

/** A question for the person Pi works for, on a card in the session (`host.ask`). */
export interface AskRequest {
    readonly conversationId: ConversationId;
    /** Unique while it waits, and the same when the call asks again: `${api.taskId}:${api.callId}`. */
    readonly id: string;
    /** The task that asks, so the card shows on its call. */
    readonly taskId: TaskId;
    /** The model's tool call id, to show the answer on the call's card. */
    readonly callId?: string;
    /** One line: what is asked, such as "Sign in to example.com". */
    readonly title: string;
    /** More words, such as what to do first. */
    readonly text?: string;
    /** Up to 6 fields; none for a question answered with the button alone ("Done"). */
    readonly fields?: readonly AskField[];
    /** The button's words: "Send" by default, or "Done" with no fields. */
    readonly submit?: string;
}

/** What the person did: answered, with the values they typed, or declined. */
export type AskAnswer =
    | {
          readonly answered: true;
          readonly by: string;
          readonly values: Readonly<Record<string, string>>;
      }
    | { readonly answered: false; readonly by: string };

/** What an extension points at on a page: a ref from the snapshot, a CSS selector, a visible label, or a point. */
export interface BrowserTarget {
    readonly ref?: string;
    readonly selector?: string;
    readonly label?: string;
    readonly x?: number;
    readonly y?: number;
}

/** A session's browser page, as extensions use it (`host.browser`). */
export interface BrowserPageHandle {
    /** The page's address and title now. */
    readonly url: string;
    readonly title: string;
    /** The page as Pi reads it (`text`, with refs such as `[e12]`) and its controls as data. Refs last until the next. */
    snapshot(): Promise<{
        text: string;
        controls: BrowserControl[];
        truncated: boolean;
        /** Where the page is scrolled, in CSS pixels: the viewport's top and height, and the page's height. */
        scroll: { y: number; viewport: number; height: number };
    }>;
    /** What a target is: its description, its kind (an input's type, or a tag), and whether it is a field or a password. */
    inspect(
        target: BrowserTarget,
    ): Promise<{ label: string; kind: string; editable: boolean; password: boolean }>;
    navigate(url: string): Promise<void>;
    click(target: BrowserTarget): Promise<{ label: string; navigated: boolean }>;
    /** Type as Pi types: what is typed can be seen in the page. */
    type(target: BrowserTarget, text: string, options?: { submit?: boolean }): Promise<string>;
    /** Put a person's value into a field, such as a password: core never shows it, and it is not in what comes back. */
    fill(target: BrowserTarget, value: string): Promise<string>;
    select(target: BrowserTarget, value: string): Promise<string>;
    press(key: string): Promise<void>;
    scroll(target?: BrowserTarget, dy?: number): Promise<string>;
    /** Wait until text or a selector shows: true when it did in time. */
    waitFor(options: { text?: string; selector?: string; timeoutMs?: number }): Promise<boolean>;
}

/** Internal: pinned peer turn facts for local Lancet Guard asks (never widens `canSteer`). */
export type PeerGuardContext = {
    readonly principalId: string;
    readonly peerId: string;
    readonly scope: PeerRequestOp;
    readonly role?: PeerRequestRole;
    readonly turnEntry: number;
};

/** Internal: narrow `pocket-guard` predicate & ask registration for active peer turns. */
export interface PeerGuardHostApi {
    readonly capture: (conversationId: ConversationId) => PeerGuardContext | undefined;
    readonly isAuthorized: (
        conversationId: ConversationId,
        pinned: PeerGuardContext | undefined,
    ) => boolean;
    readonly request: (
        asked: ApprovalRequest,
        pinned: PeerGuardContext,
        context: Context,
    ) => Promise<ApprovalAnswer>;
}

/**
 * Tool calls waiting for a human. In memory on purpose: the guard hook runs before a call's intent is stored, so after
 * a restart the hook runs again and asks again, unless its memo already holds the answer.
 */
export class Approvals {
    readonly #pending = new Map<
        string,
        {
            request: ApprovalRequest;
            peerGuard?: PeerGuardContext;
            resolve: (answer: ApprovalAnswer) => void;
        }
    >();
    readonly #peerGuardRequests = new WeakMap<ApprovalRequest, PeerGuardContext>();
    readonly #listeners = new Set<(conversationId: ConversationId) => void>();
    readonly #observers = new Set<(change: ApprovalTransition) => void>();
    readonly #requesterOf: (conversationId: ConversationId) => string | undefined;

    readonly #canSteer: (id: ConversationId, by: string) => boolean;
    readonly #peerGuardAuthorized?: (id: ConversationId, pinned: PeerGuardContext) => boolean;

    constructor(
        requesterOf: (conversationId: ConversationId) => string | undefined,
        canSteer: (id: ConversationId, by: string) => boolean,
        peerGuardAuthorized?: (id: ConversationId, pinned: PeerGuardContext) => boolean,
    ) {
        this.#requesterOf = requesterOf;
        this.#canSteer = canSteer;
        this.#peerGuardAuthorized = peerGuardAuthorized;
    }

    request(asked: ApprovalRequest, context: Context): Promise<ApprovalAnswer> {
        return this.#register(asked, undefined, context);
    }

    /**
     * Internal: register a local Lancet Guard ask for an active peer-requested turn.
     * Never accepts forms or `ownerOnly` asks, never exposes peer guard state on wire DTOs,
     * and fails closed unless the live requester still matches `pinned`.
     */
    requestPeerGuard(
        asked: ApprovalRequest,
        pinned: PeerGuardContext,
        context: Context,
    ): Promise<ApprovalAnswer> {
        if (
            asked.form !== undefined ||
            asked.ownerOnly === true ||
            this.#peerGuardAuthorized === undefined
        ) {
            return Promise.resolve({ allow: false, by: "system" });
        }

        const requestedBy = this.#requesterOf(asked.conversationId);

        if (
            requestedBy === undefined ||
            requestedBy !== pinned.principalId ||
            !this.#peerGuardAuthorized(asked.conversationId, pinned)
        ) {
            return Promise.resolve({ allow: false, by: "system" });
        }

        return this.#register(asked, Object.freeze({ ...pinned }), context);
    }

    /** Internal: pinned peer guard context associated with an active registered Guard ask, if any. */
    peerGuardFor(request: ApprovalRequest): PeerGuardContext | undefined {
        return this.#peerGuardRequests.get(request);
    }

    #register(
        asked: ApprovalRequest,
        peerGuard: PeerGuardContext | undefined,
        context: Context,
    ): Promise<ApprovalAnswer> {
        // Who asked is fixed now: someone writing to Pi while the call waits does not become its requester.
        const { requestedBy: _ignored, ...rest } = asked;
        const requestedBy = this.#requesterOf(asked.conversationId);
        const request: ApprovalRequest =
            requestedBy === undefined ? rest : { ...rest, requestedBy };

        if (peerGuard !== undefined) {
            this.#peerGuardRequests.set(request, peerGuard);
        }

        const existing = this.#pending.get(request.id);

        if (existing !== undefined) {
            existing.resolve({ allow: false, by: "superseded" });
            this.#changed({ event: "resolved", request: existing.request, outcome: "superseded" });
        }

        const answered = new Promise<ApprovalAnswer>((resolve) => {
            this.#pending.set(request.id, {
                request,
                ...(peerGuard === undefined ? {} : { peerGuard }),
                resolve,
            });
        });

        this.#emit(request.conversationId);
        this.#changed({ event: "created", request });

        return awaitWithContext(answered, context).finally(() => {
            if (this.#pending.get(request.id)?.request === request) {
                this.#pending.delete(request.id);
                this.#emit(request.conversationId);
                this.#changed({ event: "resolved", request, outcome: "cancelled" });
            }
        });
    }

    answer(id: string, answer: ApprovalAnswer): boolean {
        const pending = this.#pending.get(id);

        if (pending === undefined) {
            return false;
        }

        if (answer.allow) {
            const by = pending.request.requestedBy;

            if (by === undefined) {
                return false;
            }

            const allowed =
                pending.peerGuard !== undefined
                    ? pending.request.form === undefined &&
                      pending.request.ownerOnly !== true &&
                      by === pending.peerGuard.principalId &&
                      this.#peerGuardAuthorized?.(
                          pending.request.conversationId,
                          pending.peerGuard,
                      ) === true
                    : this.#canSteer(pending.request.conversationId, by);

            if (!allowed) {
                return false;
            }
        }

        this.#pending.delete(id);
        pending.resolve(answer);
        this.#emit(pending.request.conversationId);
        this.#changed({
            event: "resolved",
            request: pending.request,
            outcome: answer.allow ? "allowed" : "denied",
        });

        return true;
    }

    /**
     * Atomically resolve ONLY if `expectedRequest` is still the exact live pending object under
     * `expectedRequest.id` (never consumes a replacement or restarted request with the same id).
     */
    answerExact(expectedRequest: ApprovalRequest, answer: ApprovalAnswer): boolean {
        const pending = this.#pending.get(expectedRequest.id);

        if (pending === undefined || pending.request !== expectedRequest) {
            return false;
        }

        return this.answer(expectedRequest.id, answer);
    }

    /** Exact live pending `ApprovalRequest` by id, if currently waiting. */
    getPending(id: string): ApprovalRequest | undefined {
        return this.#pending.get(id)?.request;
    }

    forConversation(conversationId: ConversationId): ApprovalRequest[] {
        return [...this.#pending.values()]
            .map((pending) => pending.request)
            .filter((request) => request.conversationId === conversationId);
    }

    all(): ApprovalRequest[] {
        return [...this.#pending.values()].map((pending) => pending.request);
    }

    subscribe(listener: (conversationId: ConversationId) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    /** Internal: the public facade filters and redacts these transitions before delivery. */
    observe(listener: (change: ApprovalTransition) => void): () => void {
        this.#observers.add(listener);

        return () => this.#observers.delete(listener);
    }

    #changed(change: ApprovalTransition): void {
        for (const observer of this.#observers) {
            observer(change);
        }
    }

    #emit(conversationId: ConversationId): void {
        for (const listener of this.#listeners) {
            listener(conversationId);
        }
    }
}

/** What a command gives back: a notice for the person who ran it alone, or a card of plain text for everyone here. */
export type CommandResult =
    | { type: "toast"; level: "info" | "warning" | "error"; message: string }
    | { type: "card"; output: string };

/** Who ran a command and where, with the durable task that runs it: read and change documents through it. */
export interface CommandContext {
    readonly user: Readonly<Pick<User, "id" | "name" | "role">>;
    readonly conversationId: ConversationId;
    readonly cwd: string;
    readonly signal: AbortSignal;
    readonly snapshot: DocumentReader["snapshot"];
    readonly context: Context;
    /** Change documents in one commit; answers what `change` returns. */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/**
 * A command people run from the message box (`web.command(name, command)`), without asking Pi. `scope` says who may run
 * it: `"conversation"`, whoever may drive the session; `"global"`, the owner alone. Either way it runs in the session it
 * was typed in, and its card goes there.
 */
export interface ExtensionCommand {
    description: string;
    args?: string;
    scope: "conversation" | "global";
    handler(args: string, context: CommandContext): CommandResult | Promise<CommandResult>;
}

/** What browsers know about a command: no handler, and no file. The id changes with each version of its module. */
export type CommandInfo = Omit<ExtensionCommand, "handler"> & { id: string; name: string };

/**
 * Shapes one model request: the payload Pi built and the model. Returns a replacement payload, or undefined to keep
 * it.
 */
export type ModelRequestShaper = (payload: unknown, model: Model<Api>) => unknown | undefined;

/** An execution environment provider for a workspace URI scheme. */
export interface WorkspaceProvider {
    env(cwd: string): ExecutionEnv;
    resolveCwd(cwd: string, signal?: AbortSignal): Promise<string>;
    /**
     * Whether workspaces of this scheme are isolated from host tools and host `commandEnv`.
     * Defaults to `true` since 0.34.0 (breaking change of this experimental interface); set `isolated: false` only
     * for providers that intentionally need host tools, the host browser, host `commandEnv`, or moving sessions across
     * the isolation boundary.
     * @experimental @since 0.31.0
     */
    readonly isolated?: boolean;
    /** Optional cleanup when no active session remains on `cwd` (after archive or removal). @experimental @since 0.31.0 */
    disposeWorkspace?(cwd: string): Promise<void> | void;
    /** Optional reason why `cwd` can no longer run (e.g. a deleted sandbox); undefined when available. @experimental @since 0.31.0 */
    unavailable?(cwd: string): string | undefined;
    /**
     * Optional synchronous description of `cwd` (remote platform and human-readable path) from what the provider already
     * knows. Core never awaits it; invalid values or throws count as no answer.
     * @experimental @since 0.34.0
     */
    describe?(cwd: string): { platform?: string; displayPath: string } | undefined;
    /**
     * Whether `user` may steer a session working in `cwd`. Missing means yes. When it throws, or while no provider is registered, only the owner may.
     * @experimental @since 0.34.0
     */
    maySteer?(cwd: string, user: { id: string; role: string }): boolean;
    /**
     * Optional on-demand workspace access for Files, Changes, current branch, `@` suggestions, and
     * explicitly opted-in owner-only Git write operations.
     * Must return promptly without performing network I/O; return `undefined` when unavailable.
     *
     * Confinement is fail-closed owner-only by default: pathname-based checks provide best-effort
     * filtering rather than a descriptor-anchored security sandbox, so core restricts remote
     * `WorkspaceAccess` to the live account owner before invoking this hook or doing network I/O.
     * @experimental @since 0.34.0
     */
    workspaceAccess?(cwd: string): WorkspaceAccess | undefined;
    /**
     * Optional synchronous declaration of which bounded write operations this provider opts into
     * for `cwd` (never performs network I/O). Missing or falsy entries keep writes disabled.
     * @experimental @since 0.34.0
     */
    workspaceWriteCapabilities?(cwd: string): WorkspaceWriteCapabilities | undefined;
    /**
     * Optional synchronous opaque machine/trust generation token for `cwd` (never performs network
     * I/O). Must change whenever machine identity, target configuration, or host trust changes so
     * core can invalidate caches and reject stale write confirmations behind the same `cwd`.
     * @experimental @since 0.34.0
     */
    workspaceGeneration?(cwd: string): string | undefined;
    /**
     * Optional cleanup called once during server shutdown, after the harness closes, so in-flight remote tool calls
     * resume as interrupted after a restart instead of failing with a closed connection. Bounded to 5 s.
     * @experimental @since 0.34.0
     */
    shutdown?(): Promise<void> | void;
}

/** What the app gives its extensions. Extensions are reloaded on edit; the host is not. */
/** Internal: positive live owner authority result for SSH tool execution. */
export type SshToolAuthorityResult =
    | {
          readonly ok: true;
          readonly ownerId: string;
          readonly ownerName: string;
          readonly ownerGeneration: string;
          readonly providerToken: symbol;
          readonly cwd: string;
          readonly rootCwd: string;
          readonly runTaskId: string;
      }
    | {
          readonly ok: false;
          readonly reason: string;
      };

export interface PocketHost {
    readonly guard: LancetGuard;
    readonly approvals: Approvals;
    /** Read-only approval snapshots and events, with source audience checks. @experimental @since 0.30.0 */
    readonly pendingApprovals: PendingApprovalsApi;
    readonly agentDir: string;
    readonly dataDir: string;
    /** The running server's Pi Pocket package version, not the extension API level. */
    readonly pocketVersion: string;
    /** Fresh on-demand runtime facts line (boot time, build vs HEAD restart state, host load, heavy jobs). */
    runtimeFacts?(): string | undefined;
    /** Local metadata for an exact provider/modelId; no sign-in check or network request. */
    modelInfo(spec: string):
        | {
              model: ModelRef;
              name: string;
              thinkingLevels: ModelThinkingLevel[];
              contextWindow?: number;
              cost?: { input: number; output: number };
          }
        | undefined;
    /** Pi's configured extra skill paths, from its settings. */
    skillPaths(): string[];
    /** Pi's skills for a session working in `cwd`, from the places Pi looks (`skills.ts`). */
    skills(cwd: string): Skill[];
    /**
     * `provider/modelId` (or a bare model id) to a signed-in model whose sign-in has not expired, or an error that says
     * it is not available. The error names no other models: models are a person's to choose.
     */
    resolveModel(spec: string): ModelRef;
    /**
     * The models Pi may start subagents on, as the owner allowed them (`provider/modelId`).
     * Empty, the default: none.
     */
    subagentModels(): readonly string[];
    /**
     * Why Pi may not use a model now, in words for Pi to pass on (not known here, its provider not signed in, or its
     * sign-in expired), or undefined when it may. `fresh` asks the provider's sign-in again first.
     */
    modelProblem(ref: ModelRef, fresh?: boolean): Promise<string | undefined>;
    /**
     * The classifier model the owner chose in Providers (`provider/modelId`), or undefined when none is chosen. Pi
     * Pocket names no classifier on its own.
     *
     * @experimental @since 0.31.0
     */
    classifierModel(): string | undefined;
    /**
     * One classifier-model call: typed `questions` about `state`, answered by the classifier that `request.model`
     * names, or by the owner's chosen classifier when it names none (`classify.ts`). It runs through Pi's model
     * runtime with the owner's stored provider sign-ins and keys, exactly as a session's own model calls do. It throws
     * when no classifier is named or chosen, when the model is not a classifier here, when its provider has no stored
     * sign-in or key, or when the call fails; it never wakes a session.
     *
     * @experimental @since 0.31.0
     */
    classify(request: ClassifyRequest): Promise<Record<string, ClassifierAnswer>>;
    /**
     * Register a model provider with Pi's model runtime, as a Pi extension does: `config` is Pi's own provider
     * configuration, including the models it starts with and how it refreshes them. The last registration of a name
     * wins. Returns how to remove it again, which puts back the registration before it; a removal of a registration
     * that is not the last one changes nothing.
     */
    registerModelProvider(provider: string, config: ProviderConfig): () => void;
    /** @experimental @since 0.28.0 */
    registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void;
    /**
     * Validated description of a workspace address from its active provider's `describe(cwd)` hook, or undefined for
     * local folders, missing providers, or missing/invalid descriptions.
     * @experimental @since 0.34.0
     */
    describeWorkspace?(cwd: string): { platform?: string; displayPath: string } | undefined;
    /**
     * Whether the server has begun shutting down (`app.close()`). Lets a module's `web.onDispose` distinguish a live
     * reload from server shutdown (where workspace providers should leave connections for `shutdown()`).
     * @experimental @since 0.34.0
     */
    closing(): boolean;
    /**
     * Add one activity line to a session's chat (`ChatDoc`), never sending push notifications and working even when
     * the session's workspace is unavailable. `text` is cleaned to one line of at most 200 characters. With `by`, the
     * line belongs to that person (who must exist and see the session, else returns `false`); without `by`, the line is
     * the app's own ("Pi Pocket").
     * @experimental @since 0.34.0
     */
    activity?(conversationId: ConversationId, text: string, by?: string): Promise<boolean>;
    /**
     * Shape the request every model call sends: `shape` returns a replacement payload, or undefined to keep it. It runs
     * after Pi and the caller shaped the request, closest to the wire. Returns how to stop shaping. Only the modules
     * the owner turned on shape requests.
     */
    shapeModelRequests(shape: ModelRequestShaper): () => void;
    /**
     * Fetch for an address from outside (a model, a page, a person): it reaches only public internet addresses, checked
     * where each connection is made and at each redirect (`public-fetch.ts`).
     *
     * @experimental In 0.20: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    readonly fetchPublic: FetchPublic;
    /** Who Pi works for in a conversation now: whose message led to its current work. */
    requesterOf(conversationId: ConversationId): string | undefined;
    /**
     * The role of a person by id, as core decides it; undefined for an id that is not a person here.
     *
     * @experimental In 0.27: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    roleOf(personId: string): Role | undefined;
    /** Internal: check the current steering access of the person recorded on deferred work. */
    canSteer(conversationId: ConversationId, personId: string | undefined): boolean;
    /** Internal: verify positive live unscoped owner authority for an SSH tool call (never accepts missing/stale requesters). */
    resolveSshToolAuthority?(
        conversationId: ConversationId,
        context?: Context,
    ): Promise<SshToolAuthorityResult>;
    /** Internal: subscribe to owner credential/authority changes (e.g. owner token rotation). */
    onOwnerAuthChanged?(listener: () => void): () => void;
    /** Internal: whether a conversation (or its root) is on an SSH workspace requiring owner-only Lancet Guard decisions. */
    isOwnerOnlyGuardConversation?(conversationId: ConversationId): boolean;
    /** Internal: notify core that a workspace boundary's steering or availability policy changed. */
    workspacePolicyChanged?(boundary: string): Promise<void>;
    /** Internal: narrow `pocket-guard` predicate & ask registration for active peer turns; never widens `canSteer`. */
    readonly peerGuard?: PeerGuardHostApi;
    /** Internal: narrow trusted Gondolin sandbox provisioner registered for B-selected sandbox-only peer links. */
    registerPeerSandboxProvisioner?(provisioner: PeerSandboxProvisioner): () => void;
    /**
     * Listen to what happens in the app: sessions made, renamed, and archived, messages people send to Pi, and
     * runs that start and end. Returns how to stop; pass that to `web.onDispose`. PiP's conversations send none.
     *
     * @experimental In 0.22: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    on<E extends AppEventName>(event: E, listener: (data: AppEvents[E]) => unknown): () => void;
    /**
     * Ask the person Pi works for on a card in the session, as an approval asks: their answer, with the values they
     * typed, goes to the extension, never to Pi or into the transcript. Do not keep the values in a memo or a document.
     *
     * @experimental In 0.22: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    ask(request: AskRequest, context: Context): Promise<AskAnswer>;
    /**
     * Hide a value from what Pi and people read: command output as it streams, every tool's result, and people's
     * messages to Pi. It shows as `[label]`. Returns how to stop; pass that to `web.onDispose`.
     *
     * @experimental In 0.22: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    hide(value: HiddenValue): () => void;
    /**
     * Add environment variables to the commands Pi and people run in sessions (bash, `!` commands, checks), chosen for
     * each command. Returns how to stop; pass that to `web.onDispose`.
     *
     * @experimental In 0.22: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    commandEnv(provider: CommandEnvProvider): () => void;
    /**
     * Add a note for the model after a person's message, as a separate entry: `annotate` returns its text, or undefined
     * for none. Only a message placed at once (an idle conversation with nothing queued) gets notes. Returns how to
     * stop; pass that to `web.onDispose`.
     *
     * @experimental @since 0.30.0 (docs/extensions/policies/api-stability.md).
     */
    annotateTurns(name: string, annotate: TurnAnnotator): () => void;
    /**
     * A session's browser page, the one Pi and people use: opened when `open` is true, else only when it is open
     * already. Undefined while the Browser module is off, or with no page.
     *
     * @experimental In 0.22: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    browser(
        conversationId: ConversationId,
        options?: { open?: boolean },
    ): Promise<BrowserPageHandle | undefined>;
    /** Report something odd to the log and the connected clients: with `conversationId`, to that session's tabs only. */
    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void;
    /**
     * Stop one running tool call of a conversation, by its call id: its result says it was aborted, with what it
     * printed, and the run goes on. False when no such call runs.
     */
    stopToolCall(conversationId: ConversationId, callId: string): Promise<boolean>;
    /** Whether a run of the conversation waits for a provider's limit to clear (`limit-gate.ts`): no stall. */
    waitsForLimit(conversationId: ConversationId): boolean;
    /** Tell the owner that work in a session passed a hard limit: a notice in their tabs, and a push notification. */
    alertOwner(conversationId: ConversationId, title: string, body: string): void;
    /** Internal: optional final-answer verdict shared by parent reports and notifications. */
    classifyRunOutcome?(
        conversationId: ConversationId,
        answerId: number,
        answer: string,
    ): Promise<string | undefined>;
    /** Internal: redact hidden owner values from text before sending to a classifier. */
    redactHidden?(text: string, conversationId: ConversationId): string;
    /** Internal: character offset up to which `text` is safe to emit while streaming without splitting a hidden value. */
    redactHiddenSafe?(text: string, conversationId: ConversationId): number;
    /**
     * Why work Pi would start in a conversation with nobody asking (a subagent's report, say) may not start now: the
     * spend limit its session or whoever pays there reached. Undefined when it may.
     */
    heldBack(conversationId: ConversationId): string | undefined;
    /** True when `conversationId` (or its root session) originated from a peer link. Internal. */
    isPeerOriginConversation?(conversationId: ConversationId): boolean;
    /** Enforce the originating peer link's stored model ceiling for a peer-origin session or descendant. Internal. */
    assertPeerOriginModelAllowed?(conversationId: ConversationId, modelSpec: string): void;
    /** Call `listener` whenever the owner changes a spend limit; returns how to stop. */
    onLimitsChanged(listener: () => void): () => void;
    /**
     * Data from outside (a chat message, a feed's item, a service's event) delivered to an existing session, or to PiP,
     * as a message from a person, the path webhooks use (`inbox.ts`). Undefined on a server started before 0.29.0.
     *
     * @experimental In 0.29: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    readonly inbox?: InboxApi;
    /**
     * Sessions that a session starts and messages (`linked-sessions.ts`): each one is an ordinary session, linked to the
     * one that started it. The checks of the person Pi works for apply, and a call repeated with its key acts once.
     *
     * @experimental In 0.14: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    readonly linkedSessions: LinkedSessionsApi;
    /**
     * Ordinary sessions an extension starts (`extension-sessions.ts`): a top-level session, like New session, for the
     * person Pi works for in the source. A call repeated with its key returns the first session and sends its message
     * once.
     *
     * @experimental In 0.28: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    readonly sessions: SessionsApi;
    /**
     * Compaction of a session's context that an extension asks for (`extension-compaction.ts`): as the person Pi works
     * for in the source, with the checks of a person's compaction, one at a time, and once for a key.
     *
     * @experimental @since 0.33.0 (docs/extensions/policies/api-stability.md).
     */
    readonly compaction: CompactionApi;
    /** The conversation's current working folder or workspace URI. @experimental @since 0.28.0 */
    cwdOf(conversationId: ConversationId): string;
    /** Messages to Pi for later: the schedule tool sets up Pi's own. */
    readonly schedules: Pick<Schedules, "add" | "cancel" | "limits" | "list" | "relevant" | "task">;
    /** Archived sessions cleaned up and removed from the app. */
    readonly sessionCleanup: Pick<
        SessionCleanup,
        | "plan"
        | "cleanUp"
        | "remove"
        | "removeWithStats"
        | "storageStatus"
        | "jobStatus"
        | "startRemove"
        | "schedulePurge"
        | "cancelPurge"
    >;
    /** A bounded status view for this session and its visible immediate workers. */
    jobSupervision(source: ConversationId, after?: string): Promise<JobSupervision>;
    /** Commands Pi runs in the background: the background tool starts, reads, and stops them. */
    readonly background: Pick<
        BackgroundTasks,
        | "start"
        | "read"
        | "head"
        | "lines"
        | "output"
        | "stop"
        | "stopJob"
        | "controlJob"
        | "list"
        | "limits"
        | "task"
        | "describe"
        | "summarizeEnd"
        | "takesTurns"
        | "heavyTurns"
    >;
    /** Sessions' goals: the goals extension runs their checks and counts them. */
    readonly goals: Pick<Goals, "get" | "run" | "record" | "mayContinue">;
    /** The built-in browser: a page per conversation, which the people in it watch and use too. */
    readonly browsers: Pick<Browsers, "open">;
    /** PiP, the owner's assistant: what its tools do, each as PiP's person (`pip.ts`). */
    readonly pip: Pick<
        Pip,
        | "ownerOf"
        | "ownerName"
        | "task"
        | "sessions"
        | "peerSessions"
        | "peerWorkers"
        | "read"
        | "readPeer"
        | "start"
        | "startPeer"
        | "send"
        | "sendPeer"
        | "stop"
        | "stopPeer"
        | "archive"
        | "archivePeer"
        | "approvals"
        | "deny"
        | "status"
        | "schedules"
        | "schedule"
        | "countSchedule"
        | "cancelSchedule"
        | "follow"
        | "followPeer"
        | "watchPr"
        | "prWatch"
        | "addRepoWatch"
        | "repoWatches"
        | "removeRepoWatch"
    >;
    /** PiP's compactions: its extension's hook has PiP write its own summaries. */
    readonly pipCompaction: Pick<PipCompaction, "summarize">;
    /** Sessions' watches of their pull requests: Pi's watch_pr tool starts and stops them. */
    readonly watches: Pick<Watches, "task" | "start" | "stop" | "get">;
    /** Repository watches: the triggers extension runs their task; PiP's repo_watch tool sets them up. */
    readonly repoWatches: Pick<RepoWatches, "task">;
    /** Lessons Pi keeps across sessions (`memory.ts`): the memory tool saves them, and its section lists them. */
    readonly memory: Pick<Memory, "project" | "applying" | "inForce" | "add" | "change">;
    /** Authoritative human message refs, delegation provenance, and Step 2 plan confirmation (`delegation-service.ts`). */
    readonly delegation: Pick<
        Delegation,
        | "prepareHandoff"
        | "preparePlannedHandoff"
        | "assertPlannedHandoffStillActive"
        | "expirePlans"
        | "prepareFollowUp"
        | "prepareHelper"
        | "finalizeHandoffForDestination"
        | "finalizeFollowUpForDestination"
        | "finalizeHelperForDestination"
        | "redactCard"
        | "setInherited"
        | "appendInherited"
        | "listRefs"
        | "proposePlan"
        | "cancelPlanByAgent"
        | "bindHandoffWorker"
        | "releaseFailedHandoff"
        | "rollbackFollowUpWake"
        | "markHandoffSettled"
        | "noteWorkerSettled"
        | "registerAntigravityOutcome"
        | "reconcileAntigravityHandoffs"
        | "preparePlanForRelay"
        | "confirmPlanRelay"
        | "decidePlanFromRelay"
        | "status"
        | "setConfirmNotes"
        | "confirmNotesEnabled"
    >;
    /**
     * Surfaces in a chat (`surfaces/relay.ts`), for the relay: the numbered text of a card and where it went, and a
     * message from a chat read as an action on it. Internal: the relay's module is the one caller. `fromRelay` trusts the
     * `ownerIds` its caller gives it, as `inbox.deliver` trusts a `trusted` sender: every module runs in the server with
     * the owner's own rights, and the owner turns drop-ins on, so a module that lies here could do more by other ways.
     */
    readonly surfaces?: SurfacesRelayApi;
    /**
     * Text from elsewhere made safe for Pi to read (`fence.ts`): `quoted` gives one line, cut to `max`, without
     * invisible characters or any tag, in quotes it cannot close; `defang` keeps the lines, but no closing tag survives,
     * for text put between tags of your own. Tell Pi in the same place that it is data.
     */
    readonly text: { quoted(text: string, max?: number): string; defang(text: string): string };
    /** The thinking levels, lowest first, as a model and a session name them. */
    readonly thinkingLevels: readonly ModelThinkingLevel[];
    /** The extension gallery (`gallery.ts`): its extension's routes are the owner's way to it. */
    readonly gallery: Pick<
        Gallery,
        | "settings"
        | "setIndex"
        | "listing"
        | "installed"
        | "check"
        | "source"
        | "install"
        | "updatePreview"
        | "update"
        | "uninstall"
        | "review"
        | "share"
        | "shareTheme"
        | "reach"
    >;
    /** Updates of Pi Pocket itself (`updates.ts`): its extension's routes are the owner's way to them. */
    readonly updates: Pick<
        Updates,
        "status" | "check" | "apply" | "subscribe" | "setBeta" | "beta"
    >;
    /** The names of the tools that the modules that are on install now, built-in and drop-in. */
    toolNames(): string[];
}

/**
 * Who may use a module's web part: the owner alone (the default), anyone who can steer, or anyone who can view. People
 * invited to one session never may: a web part belongs to the whole app.
 */
export type WebAccess = "owner" | "steer" | "view";

export type WebMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A request to a module's route, as its handler gets it. */
export interface WebRequest {
    /** @experimental @since 0.28.0 */
    createSession(request: { cwd: string; title?: string }): Promise<{ id: number }>;
    /** Archive or unarchive a session from an owner-only route. @experimental @since 0.31.0 */
    archiveSession?(id: number, archived?: boolean): Promise<void>;
    /** The owner's default folder and favorite folders, for owner-only pickers. @experimental @since 0.31.0 */
    folders?(): Promise<{ defaultCwd: string; favorites: string[] }>;
    readonly method: WebMethod;
    /** The path's `:name` parts, by name. */
    readonly params: Readonly<Record<string, string>>;
    readonly query: URLSearchParams;
    /** The JSON object the browser sent; empty for GET and DELETE. */
    readonly body: Readonly<Record<string, unknown>>;
    /** Who asked. */
    readonly user: { readonly id: string; readonly name: string; readonly role: Role };
    /** Aborted when the browser stops waiting for the answer. */
    readonly signal: AbortSignal;
    /** Fresh committed document reads. Use the request's context. */
    readonly snapshot: DocumentReader["snapshot"];
    readonly context: Context;
    /** Change the module's documents; refused for viewers and after this request ends. */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
    /** The sessions the person who asked can see now, as their session list shows them (archived ones too). */
    sessions(): readonly WebSession[];
}

/** A session in a person's session list, as `WebRequest.sessions` gives it. */
export interface WebSession {
    readonly id: number;
    readonly title: string;
    readonly cwd: string;
    readonly archived: boolean;
    readonly updatedAt: number;
}

/** Committed usage counters. Experimental, since 0.28.0. */
export interface UsageTotals {
    requests: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    reasoning?: number;
    cost: number;
    lastPrompt: number;
}

/** A source's own usage and the sum for its visible descendants. Experimental, since 0.28.0. */
export interface ConversationUsage {
    readonly own: Readonly<UsageTotals>;
    readonly children: Readonly<UsageTotals> & { readonly count: number };
}

/** A route request whose named path parameter resolved to a visible conversation. */
export interface ConversationWebRequest extends WebRequest {
    readonly conversation: {
        readonly id: ConversationId;
        readonly title: string;
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly thinkingLevel: ModelThinkingLevel;
    };
    readonly linkedSessions: HumanLinkedSessions;
    /** Read the source's usage and visible descendants. Experimental, since 0.28.0. */
    conversationUsage(conversationId?: ConversationId): Promise<ConversationUsage>;
}

/**
 * What a route answers: a value sent as JSON (undefined sends `{}`), or a Web `Response` for binary or streamed
 * answers. An error made with `web.error` answers with its status and words; any other throw is a 500, whose words
 * only the owner sees.
 */
export type WebHandler = (request: WebRequest) => unknown;

/** What a module asks for when it makes a public link (`web.links.create`). */
export interface PublicLinkRequest {
    /** How long the link stays open, in hours: more than 0, and 720 (30 days) at most. */
    hours: number;
    /** How many answered posts it takes before it closes; absent: any number until its time. */
    uses?: number;
    /** Who it is for: a person's id, such as the route's `user.id`. */
    by?: string;
    /** The session it is about. */
    conversation?: number;
    /** A small JSON value of the module's own (4 KB at most), given back with the link. */
    data?: unknown;
}

/** A public link, as its module sees it. */
export interface PublicLinkInfo {
    readonly token: string;
    /** `/l/<token>`, on this server. */
    readonly path: string;
    /** The whole address on the server's public one (a tunnel's), when it has one; else null. */
    readonly url: string | null;
    readonly createdAt: number;
    readonly expiresAt: number;
    /** How many answers it takes still, or null for any number. */
    readonly uses: number | null;
    readonly by: string | null;
    readonly conversation: number | null;
    readonly data: unknown;
}

/** A module's public links: pages at `/l/<token>` for anyone with the address, drawn by `web.publicPage`. */
export interface PublicLinks {
    /** Make a link. It always closes: at its time, after its uses, or when the module ends it. */
    create(link: PublicLinkRequest): Promise<PublicLinkInfo>;
    /** One of this module's open links, or undefined. */
    get(token: string): Promise<PublicLinkInfo | undefined>;
    /** This module's open links, newest first. */
    list(): Promise<PublicLinkInfo[]>;
    /** End one of this module's links at once. Whether there was one to end. */
    end(token: string): Promise<boolean>;
}

/** A request to a public link's page, from anyone with its address: there is no person and no sign-in. */
export interface PublicPageRequest {
    readonly method: "GET" | "POST";
    /** The link the address names, still open. */
    readonly link: PublicLinkInfo;
    readonly query: URLSearchParams;
    /** The fields of a posted form; empty for GET. */
    readonly form: Readonly<Record<string, string>>;
    /** Aborted when the browser stops waiting. */
    readonly signal: AbortSignal;
    readonly context: Context;
    readonly snapshot: DocumentReader["snapshot"];
    /** Change the module's own documents; refused after the handler returns. */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/** A public page's answer: its HTML, with a status (200 when not given). */
export type PublicPageAnswer = string | { html: string; status?: number };

export type PublicPageHandler = (
    request: PublicPageRequest,
) => PublicPageAnswer | Promise<PublicPageAnswer>;

/**
 * How a module's own input shows in the transcript, while the module is on. Nothing here is stored. The model still
 * reads the message in full.
 */
export interface PresentEntry {
    /** `x.<module>.<name>`, the stored kind this presentation is for. */
    kind: string;
    /** The one line the transcript shows. */
    label: string;
    /** Matches the start of a user message only when nobody wrote that message. */
    userPrefix?: string;
}

/**
 * A module's own part of the app, the second argument of its default export: routes under `/api/x/<module>/`, a browser
 * module that adds to the app's screens, events from here to that browser module, commands for the message box, and
 * how its own inputs show. Routes, the browser module, commands, and presentations are registered while the module
 * loads; they go with it when it reloads or is turned off.
 */
export interface ExtensionWeb {
    /** The version of this API (`POCKET_API` in `extension-web.ts`). */
    readonly api: number;
    /** The module's name: its file's, without `.ts`. Its routes are under `/api/x/<module>/`. */
    readonly module: string;
    /** Answer `method` requests to `/api/x/<module>/<path>`. A part of `path` written `:name` matches any one part. */
    route(
        method: WebMethod,
        path: string,
        handle: WebHandler,
        options?: { access?: WebAccess },
    ): void;
    /** Bind a named path parameter to a conversation before calling the handler. */
    conversationRoute(
        method: WebMethod,
        path: string,
        handle: (request: ConversationWebRequest) => unknown,
        options: { conversation: string; access?: WebAccess },
    ): void;
    /**
     * The browser module that adds to the app: a `.js` file beside this module, or a folder with an `index.js` and the
     * files it imports. Browsers of the people `access` lets in load it.
     */
    client(entry: string, options?: { access?: WebAccess }): void;
    /**
     * Send the browser module an event (`pocket.on(event, …)` there): to everyone it loads for, or to one person. Never
     * throws: an event it cannot send (not JSON, too large) goes to the server's log instead.
     */
    send(event: string, data?: unknown, options?: { to?: string }): void;
    /** An error for a route to throw: whoever asked gets `status` (400 to 599) and `message` as they are. */
    error(status: number, message: string): Error;
    /**
     * Run `dispose` when this version of the module goes: replaced by an edit, turned off, or the server stopping. It
     * may return a promise: a stopping server waits for it, up to 3 s.
     */
    onDispose(dispose: () => unknown): void;
    /**
     * A command people run from the message box as `/name`, while the module loads. It goes with this version of the
     * module, as routes do. `scope: "conversation"` is for whoever may drive the session; `"global"` is the owner's.
     */
    command(name: string, command: ExtensionCommand): void;
    /**
     * How an input this module sends shows in the transcript, while the module is on. `kind` is `x.<module>.<name>`.
     * An optional `userPrefix` matches only a user message nobody wrote.
     */
    presentEntry(spec: PresentEntry): void;
    /**
     * A component for surfaces (Pi's cards, `ui`): a type `x.<module>.<Name>` with a pi-schema for its props, an
     * optional schema for the one value it binds, and a `text` function for the plain forms. Its browser half is
     * `pocket.surfaceComponent`. It goes when the module goes.
     */
    surfaceComponent(spec: SurfaceComponentSpec): void;
    /**
     * Draw the module's public pages: what anyone with one of its links (`web.links`) sees, with no sign-in, at
     * `/l/<token>`. GET shows the page; a form on it posts back to the same address. One handler for each module.
     */
    publicPage(handle: PublicPageHandler): void;
    /** Make, list, and end the module's public links. Usable while the module runs, not only while it loads. */
    readonly links: PublicLinks;
    /** Offer other modules an object of the module's own (`web.use(module)` there). One for each module, while it loads. */
    provide(service: object): void;
    /** The service a module that is on offers now, or undefined. Ask again each time: a reload replaces it. */
    use(module: string): unknown;
    /** Hear when a module's service comes, changes, or goes. Returns how to stop; it stops when this version goes. */
    onService(module: string, listener: () => void): () => void;
    /** Declare the module's settings, while it loads: core keeps the owner's values and shows them in Extensions. */
    settings(fields: readonly SettingField[]): void;
    /** A setting's value now: the owner's, or its default. */
    setting(name: string): SettingValue | undefined;
    /** Hear when the owner changes the module's settings. Returns how to stop; it stops when this version goes. */
    onSettings(listener: () => void): () => void;
}

/** The shape of every module in `src/server/extensions/`: a default export building one or more extensions. */
export type ExtensionModule = {
    /** Builds the module's extensions; a module that only adds to the app returns nothing. It may be async. */
    default: (
        host: PocketHost,
        web: ExtensionWeb,
    ) => Extension | readonly Extension[] | void | Promise<Extension | readonly Extension[] | void>;
    /** The version of the extension API the module needs, when it says: a newer one than the app's is not loaded. */
    pocketApi?: unknown;
    /** True: the module's extensions also go to PiP's conversation (`pip.ts`). Anything but a boolean is refused. */
    pip?: unknown;
};
