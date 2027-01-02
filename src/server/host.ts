import type { Context } from "@earendil-works/chord/context";
import { awaitWithContext } from "@earendil-works/chord/context";
import type { ProviderConfig, Skill } from "@earendil-works/pi-coding-agent";
import type {
    Api,
    ClassifierAnswer,
    Model,
    ModelThinkingLevel,
    Provider,
} from "@earendil-works/pi-ai";
import type {
    CompactionResult,
    ConversationId,
    DocumentReader,
    Extension,
    ModelRef,
    TaskId,
    Tx,
} from "@earendil-works/pi-durable";
import type {
    Background,
    BrowserCallPage,
    CustomizationChange,
    FolderPlaces,
    Gallery,
    GoalChecks,
    Guard,
    Lessons,
    SessionCleanup,
    ToolCallRef,
    TranscriptRecall,
    Updates,
} from "pi-pocket";
import type { ClassifyRequest } from "./classify.ts";
import type { Role, User } from "./config.ts";
import type { ApprovalCall, ApprovalChoice, ToolApprovals } from "./api/approvals.ts";
import type { FetchPublic } from "./public-fetch.ts";
import type { BrowserControl } from "./browser/page.ts";
import type { CommandEnvProvider, HiddenValue } from "./hidden.ts";
import type { TurnAnnotator } from "./turn-notes.ts";
import type { AgentRuns, LinkedSupervision } from "./api/agents.ts";
export type { LinkedActivity, LinkedHistoryItem, LinkedHistoryResult } from "./api/agents.ts";
import type { AppEventName, AppEvents } from "./app-events.ts";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { SettingField, SettingValue } from "./extension-settings.ts";
import type { ApprovalTransition, PendingApprovalsApi } from "./pending-approvals.ts";
import type { CardsApi } from "./api/cards.ts";
import type { SurfaceComponentSpec } from "./surfaces/components.ts";
import type { RelayApi } from "./api/relay.ts";
import type { Widgets } from "./api/widgets.ts";

export type { SettingField, SettingValue } from "./extension-settings.ts";

export type { AppEventName, AppEvents } from "./app-events.ts";

export type { BrowserControl } from "./browser/page.ts";
export type { CommandEnvProvider, CommandRun, HiddenValue } from "./hidden.ts";

/** A provider's sign-in in another program on this computer: Pi Pocket offers none of its own for it. */
export interface OutsideSignIn {
    /** Ask that program again. True when the provider's models must be loaded again, as the sign-in changed. */
    check(): Promise<boolean>;
    /** The line of the provider's row in Providers, when the usual one would leave something out. */
    about?(): string | undefined;
    /** What to do instead, for a person who signs in here. */
    readonly help: string;
}

/** One limit of a provider's account: how much of it is used in a window of time. */
export interface UsageLimit {
    /** The window's length, which also names it: 300 is the 5-hour window. */
    readonly minutes: number;
    /** Percent used, from 0 to 100. */
    readonly used: number;
    /** When the window resets, in epoch milliseconds. */
    readonly resetAt?: number;
    /** For a limit of some models only: a word in their ids, such as `opus`. */
    readonly model?: string;
    /** The provider refuses requests for it now, whatever `used` says. */
    readonly reached?: boolean;
}

/** What is left of the account's limits, for a provider that has no usage endpoint in core. */
export interface ProviderUsage {
    /** Whether the account has limits, as last known: `false` also drops the numbers of before. Undefined: not known. */
    available(): boolean | undefined;
    /** All limits now, without a request to a model. None when it cannot say. */
    ask(signal: AbortSignal): Promise<readonly UsageLimit[]>;
}

/** What a native provider tells about itself. */
export interface NativeProviderOptions {
    readonly signIn?: OutsideSignIn;
    readonly usage?: ProviderUsage;
    /**
     * End what the provider holds, such as its processes. `removed`: no request comes after those on their way. `stop`:
     * the server ends, and work that goes on is stored, so end all of it now, in 5 seconds at most.
     */
    close?(reason: "removed" | "stop"): void | Promise<void>;
}

/** Where a request to a provider comes from. */
export interface RequestPlace {
    readonly conversationId: ConversationId;
    /** Its session: itself, or the one that its subagent works for. */
    readonly session: ConversationId;
    /** The folder it works in, only when that is on this computer. */
    readonly folder?: string;
    /** Whether a run of the conversation goes on now. */
    running(): boolean;
}

/** An ONNX runtime for a module's local model. */
export interface OnnxRuntimeInstall {
    /** The model's folder in `models/` of the data folder: 1 to 40 lowercase letters, digits, and `-`. */
    readonly name: string;
    /** What people call the model, for the words of an error. */
    readonly feature: string;
    readonly signal: AbortSignal;
}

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
    /** For its lead: the commands of what still runs there, so that it is not finished. Since 0.37.0. */
    left?: string[];
    /** While it works: when its run started. */
    since?: number;
    /** While it works: what it waits on now, in words ("its bash call", "its model"). */
    doing?: string;
    /** Worktree lifecycle state for worktree workers, with the same audience rule as `title`. Since 0.36.0. */
    worktree?: {
        branch: string;
        state: "active" | "accepted" | "releasing" | "released";
        /** Why a released (`accepted`) worktree is still there after its time. */
        stays?: string;
        /** Refs of uncommitted work that was saved before the worktree went. */
        saved?: string[];
        /** Present only for an authorized direct lead when a released lead-accepted worker's history can be paged. */
        history?: true;
    };
}

/**
 * Sessions that a session starts and messages (`linked-sessions.ts`). Each acts as the person Pi works for in `source`,
 * with their checks; a call made again with the same `key` acts once, and returns what the first did.
 */
export interface LinkedSessionsApi extends LinkedSupervision {
    /**
     * Start a session linked to `source`, in `cwd` or its folder, with a copy of its agent settings but not its history,
     * and send it `message` as its first message. `model` is `provider/modelId`; `thinking` any level; one the model lacks becomes its nearest lower one, else its lowest.
     * With `worktree` (since 0.33.0), it works in a git worktree of its own made from that folder, as a person's
     * worktree session does, and the result names it. `signal` (since 0.37.0) stops the making of that worktree, and
     * what was made of it goes.
     */
    start(
        source: ConversationId,
        request: {
            title?: string;
            message: string;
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
    }>;
    /**
     * Send `message` to the linked session at address `to`: at its next pause, or with `steer: false` after its run.
     * `answers` says whether its final answer comes back to the source by itself (the source started it, and did not
     * turn its answers off with `reports`); otherwise the message asks it to reply when an answer is needed. `busy`
     * says whether it was at work, and `queued` how many messages wait before this one (since 0.33.0).
     */
    send(
        source: ConversationId,
        request: { to: string; message: string; steer?: boolean; interrupt?: boolean },
        key: string,
    ): Promise<{ answers?: boolean; busy?: boolean; queued?: number }>;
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
    ): Promise<{
        busy: boolean;
        withdrawn?: number;
        jobs?: { id: string; command: string; running?: true }[];
    }>;
    /**
     * Archive the linked session at address `to`, or bring it back when `archived` is false. Returns whether it is
     * archived now, and how many of its repeating schedules keep running. Since 0.33.0, only the session that started it
     * may. Since 0.37.0 an archive also releases a worker's worktree, as `accept` does, after `delayHours`.
     */
    archive(
        source: ConversationId,
        request: { to: string; archived?: boolean },
        key: string,
    ): Promise<{ archived: boolean; repeating: number; delayHours?: number }>;
    /**
     * Explicitly accept an eligible direct worktree worker's result, and remove its worktree and archive it after the
     * owner's delay, or once nothing uses it. New work cancels the release.
     * Since 0.36.0.
     */
    accept?(
        source: ConversationId,
        request: { to: string },
        key: string,
    ): Promise<{ accepted: boolean; scheduled: boolean; delayHours?: number }>;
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
    ): Promise<{ session: ConversationId }>;
}

/**
 * A session's compaction that an extension asks for (`extension-compaction.ts`), as the person Pi works for there, with
 * the checks of a person's compaction. One runs at a time, and a call repeated with its key acts once.
 */
export interface CompactionApi {
    /**
     * Start compacting the context of `source`, with `instructions` for its summary, or find the one that runs.
     * `reason` (default `"manual"`) is what the compaction's entry and status record.
     *
     * @experimental @since 0.33.0
     */
    start(
        source: ConversationId,
        request: { instructions?: string; reason?: "manual" | "threshold" },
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
    /** Only the owner can see this review and allow or decline it. */
    ownerOnly?: boolean;
    /** A finite owner-only decision. Core gives each presentation its own id, even after a restart. */
    choice?: ApprovalChoice & { id: string };
    /** Only the owner can approve the exact change shown on this card (`customizations.ts`). */
    customization?: {
        file: string;
        title: string;
        summary: string;
        /** The tap was received. It can still be cancelled before the change goes live. */
        pending?: true;
        /** The exact npm action, package, release and requirements displayed to the owner. */
        npm?: { action: "install" | "update" | "remove"; digest: string };
        disable?: { digest: string };
        /** A machine build (`dep-builder.ts`): its lockfile card, the card of its built files, or one combined card. */
        build?: { phase: "lockfile" | "artifacts" | "combined"; digest: string };
        /** A staged Undo that puts an owned store back to its snapshot: the summary says so. */
        storeUndo?: { digest: string };
        /** It changes a built-in module in place (`module-edits.ts`): the files that change. */
        edit?: { files: string[] };
        /** One approval for these drop-ins and exactly these helper operations. */
        group?: {
            schema: "group-2";
            helpers: { file: string; operation: "create" | "edit" | "remove-created" }[];
            /** Of the exact change (`consentTo`). The tap says it again: a page that cannot show it cannot allow it. */
            digest: string;
            /** It puts the version before the last change back. */
            undo?: true;
            /** Each drop-in that gets the new code, and those of its own files that change. */
            members: { file: string; files: string[] }[];
        };
        /**
         * 1 change of a whole app (design §2.4): the tap says `{ schema: "app", digest, look, updates }` again, with
         * the owner's 2 choices: the look, and "Let Pi update this app".
         */
        app?: {
            digest: string;
            name: string;
            key: string | null;
            members: { file: string; joins: boolean; on: boolean; changes: readonly string[] }[];
            /** A member has a browser part: the card offers "Turn on without this look". */
            look: boolean;
            /** The card can offer "Let Pi update this app". */
            updates: boolean;
        };
    };
    /**
     * A question for a person instead of a call to allow (`host.ask`): what the card asks, and its fields. Only the
     * person Pi works for answers it; anyone who can steer can decline it. Its values go to the asker, never here.
     */
    form?: AskForm;
}

/** What an ask's card shows (`ApprovalRequest.form`). */
export type AskForm = { title: string; text?: string; fields: AskField[]; submit: string };

/** The answer to an approval; an ask's also carries what the person typed, which no one else sees. */
export type ApprovalAnswer = {
    allow: boolean;
    by: string;
    userId?: string;
    values?: Record<string, string>;
    choice?: { value: string; variant: string };
};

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

/**
 * Tool calls waiting for a human. In memory on purpose: the guard hook runs before a call's intent is stored, so after
 * a restart the hook runs again and asks again, unless its memo already holds the answer.
 */
export class Approvals {
    readonly #pending = new Map<
        string,
        { request: ApprovalRequest; resolve: (answer: ApprovalAnswer) => void }
    >();
    readonly #listeners = new Set<(conversationId: ConversationId) => void>();
    readonly #observers = new Set<(change: ApprovalTransition) => void>();
    readonly #gates = new Set<
        (request: ApprovalRequest, parent?: ApprovalCall) => string | undefined
    >();
    readonly #requesterOf: (conversationId: ConversationId) => string | undefined;

    readonly #canSteer: (id: ConversationId, by: string) => boolean;

    constructor(
        requesterOf: (conversationId: ConversationId) => string | undefined,
        canSteer: (id: ConversationId, by: string) => boolean,
    ) {
        this.#requesterOf = requesterOf;
        this.#canSteer = canSteer;
    }

    request(
        asked: ApprovalRequest,
        context: Context,
        parent?: ApprovalCall,
    ): Promise<ApprovalAnswer> {
        // Who asked is fixed now: someone writing to Pi while the call waits does not become its requester.
        const { requestedBy: _ignored, ...rest } = asked;
        const requestedBy = this.#requesterOf(asked.conversationId);
        const request: ApprovalRequest =
            requestedBy === undefined ? rest : { ...rest, requestedBy };

        for (const gate of this.#gates) {
            const refused = gate(request, parent);

            if (refused !== undefined) {
                return Promise.reject(new Error(refused));
            }
        }

        const existing = this.#pending.get(request.id);

        if (existing !== undefined) {
            existing.resolve({ allow: false, by: "superseded" });
            this.#changed({ event: "resolved", request: existing.request, outcome: "superseded" });
        }

        const answered = new Promise<ApprovalAnswer>((resolve) => {
            this.#pending.set(request.id, { request, resolve });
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

        if (
            pending === undefined ||
            (answer.allow &&
                (pending.request.requestedBy === undefined ||
                    !this.#canSteer(pending.request.conversationId, pending.request.requestedBy)))
        ) {
            return false;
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

    /** Hide the positive action on a staged card while its one tap waits for the browser. */
    preparing(request: ApprovalRequest): void {
        if (request.customization && this.#pending.get(request.id)?.request === request) {
            request.customization = { ...request.customization, pending: true };
            this.#emit(request.conversationId);
        }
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

    /**
     * Internal: `gate` sees each request before its card is made. A text refuses the request with that error, and no
     * card shows; undefined lets it ask. Gates run at once, so a gate can count requests made in parallel.
     */
    gate(
        check: (request: ApprovalRequest, parent?: ApprovalCall) => string | undefined,
    ): () => void {
        this.#gates.add(check);

        return () => this.#gates.delete(check);
    }

    /** A limit on nested calls only. No extension receives the raw gate or another call's card. */
    limit(
        { conversationId, taskId, callId }: ApprovalCall,
        max: number,
        reason: string,
    ): () => void {
        if (
            !Number.isSafeInteger(conversationId) ||
            !Number.isSafeInteger(taskId) ||
            typeof callId !== "string" ||
            !callId ||
            !Number.isSafeInteger(max) ||
            max < 0 ||
            typeof reason !== "string"
        ) {
            throw new Error(
                "host.approvals.limit: give the call, a nonnegative integer and an explanation",
            );
        }

        let count = 0;

        return this.gate((request, parent) => {
            if (
                request.conversationId === conversationId &&
                (request.taskId === taskId ||
                    (parent?.taskId === taskId && parent.callId === callId)) &&
                request.callId?.startsWith(`${callId}/`) &&
                ++count > max
            ) {
                return reason;
            }

            return undefined;
        });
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
    /** Marks workspaces of this scheme as untrusted sandboxes enforced by core. @experimental @since 0.31.0 */
    readonly isolated?: boolean;
    /** Optional cleanup when a session is archived, removed, or the server closes. @experimental @since 0.31.0 */
    disposeWorkspace?(cwd: string): Promise<void> | void;
    /** Optional reason why `cwd` can no longer run (e.g. a deleted sandbox); undefined when available. @experimental @since 0.31.0 */
    unavailable?(cwd: string): string | undefined;
}

/** What the app gives its extensions. Extensions are reloaded on edit; the host is not. */
export interface PocketHost {
    /** Lancet Guard's verdicts (`app/guard-api.ts`): nothing of the guard itself. */
    readonly guard: Guard;
    readonly approvals: ToolApprovals;
    /** Read-only approval snapshots and events, with source audience checks. @experimental @since 0.30.0 */
    readonly pendingApprovals: PendingApprovalsApi;
    readonly agentDir: string;
    readonly dataDir: string;
    /** The running server's Pi Pocket package version, not the extension API level. */
    readonly pocketVersion: string;
    /** Fresh on-demand runtime facts line (boot time, build vs HEAD restart state, host load, heavy jobs). */
    runtimeFacts(): string;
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
    /**
     * Pi's skills for a session working in `cwd`, from the places Pi looks (`skills.ts`). It reads the folder in the
     * server, which waits with it: use `projectPrompt` for a session's prompt.
     */
    skills(cwd: string): Skill[];
    /**
     * The project's AGENTS.md files and Pi's skills for a session working in `cwd`. While the folder does not answer it
     * waits, and the session says so (`folder-waits.ts`). A part that fails is its error.
     */
    projectPrompt(
        conversationId: ConversationId,
        cwd: string,
        signal: AbortSignal | undefined,
    ): Promise<{
        files: { path: string; content: string }[] | { error: string };
        skills: Skill[] | { error: string };
    }>;
    /**
     * Changes when a project's trust does, also from Pi's own CLI: what `projectPrompt` gave before is out of date.
     *
     * @experimental @since 1.0.0
     */
    trustRevision(): Promise<number>;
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
    /**
     * Register a provider that answers model requests itself (pi-ai's `Provider`, as `createProvider` makes one), such
     * as one that asks another program on this computer (`app/model-providers-api.ts`). Registrations of a name replace
     * each other as those of `registerModelProvider` do, and the return value removes this one.
     *
     * @experimental @since 1.0.0
     */
    registerNativeProvider(provider: Provider, options?: NativeProviderOptions): () => void;
    /**
     * Say what an answer of a native provider with `usage` told of its limits, for the owner's Usage panel. It need not
     * name each limit: one of some models only stays until its `resetAt`.
     *
     * @experimental @since 1.0.0
     */
    reportUsage(provider: string, limits: readonly UsageLimit[]): void;
    /**
     * Where a request to a provider comes from, by the `sessionId` in the options of its stream: the conversation whose
     * run or compaction sends it now. Undefined for any other request, such as one for a title.
     *
     * @experimental @since 1.0.0
     */
    requestPlace(sessionId: string): Promise<RequestPlace | undefined>;
    /**
     * An environment for a program that a module starts, made from `env` (most often `process.env`): without what is
     * there for Pi Pocket's own server alone, as the commands of agents have it (`agent-env.ts`).
     *
     * @experimental @since 1.0.0
     */
    agentEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
    /**
     * Install the ONNX runtime that Pi Pocket pins, for a module's local model, in `models/<name>/runtime` of the data
     * folder (`app/local-models-api.ts`). `request` is the owner's request to a route of the module, checked again.
     *
     * @experimental @since 1.0.0
     */
    installOnnxRuntime(request: WebRequest, install: OnnxRuntimeInstall): Promise<string>;
    /** @experimental @since 0.28.0 */
    registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void;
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
    /**
     * Whether only the owner can see this conversation now. This checks the audience, not the requester.
     * @since 1.0.0
     * @experimental
     */
    ownerOnlySession(conversationId: ConversationId): boolean;
    /**
     * Whether a person may steer Pi in a session now, such as the one recorded on deferred work. It gives no access.
     *
     * @experimental In 1.0.0: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    canSteer(conversationId: ConversationId, personId: string | undefined): boolean;
    /**
     * In a commit: whether a person may drive a session now (they may steer, and have the wheel while turns are on).
     *
     * @experimental @since 1.0.0
     */
    canDrive(
        tx: Tx,
        conversationId: ConversationId,
        personId: string | undefined,
    ): Promise<boolean>;
    /**
     * Whether a session can keep a plan draft: never a worker, a subagent, PiP, or one in Freehand.
     *
     * @experimental @since 1.0.0
     */
    canDraftPlan(conversationId: ConversationId): boolean;
    /**
     * Whether Pi Pocket keeps this tool name for itself (`BUILT_IN_TOOLS`), with its module on or off.
     *
     * @experimental @since 1.0.0
     */
    isBuiltInTool(name: string): boolean;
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
    /** Checked delegation, recovery and stall-watch operations. @experimental @since 1.0.0 */
    readonly agentRuns: AgentRuns;
    /** Redact hidden values from text before sending it to a classifier. */
    redactHidden(text: string, conversationId: ConversationId): string;
    /**
     * Why work Pi would start in a conversation with nobody asking (a subagent's report, say) may not start now: the
     * spend limit its session or whoever pays there reached. Undefined when it may.
     */
    heldBack(conversationId: ConversationId): string | undefined;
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
    /** Checked tool calls, sections and provider-local recovery. @experimental */
    readonly schedules: import("pi-pocket/api/messages").ScheduleActions;
    readonly watches: import("pi-pocket/api/messages").WatchActions;
    readonly pip: import("pi-pocket/api/messages").PipActions;
    /** Widget operations act only for the requester of the current tool call. */
    readonly widgets: Widgets;
    readonly artifacts: import("./api/artifacts.ts").Artifacts;
    readonly design: import("./api/design.ts").Design;
    /** Archived sessions cleaned up and removed from the app, for the owner's live request (`app/session-cleanup-api.ts`). */
    readonly sessionCleanup: SessionCleanup;
    /** Commands Pi runs in the background, checked and as copies (`app/background-api.ts`). @experimental @since 1.0.0 */
    readonly background: Background;
    /** Sessions' goals: the module that provides `goals` runs their checks and counts them (`app/goals-api.ts`). */
    readonly goals: GoalChecks;
    /**
     * A session's browser page for a tool call that runs now, with what Pi's own browser tool does (`app/browser-api.ts`).
     *
     * @experimental @since 1.0.0
     */
    browserForCall(
        call: ToolCallRef,
        options: { restore?: boolean },
        context: Context,
    ): Promise<BrowserCallPage>;
    /** Lessons Pi keeps across sessions: a tool proposes them, and a section lists them (`app/memory-api.ts`). */
    readonly memory: Lessons;
    /** Show a change to the app that the owner asked Pi for, with all the checks of `customizations.ts`. */
    applyCustomization(
        change: CustomizationChange,
        call: ToolCallRef,
        context: Context,
    ): Promise<string>;
    /** Look, and change nothing, whether a drop-in runs as it is on disk, in the tab that asked too. */
    checkExtension(file: string, call: ToolCallRef, context: Context): Promise<string>;
    /** Change several files of a drop-in as one, or turn a new one on with them: `customizations.ts` says how. */
    stageExtension(
        file: string,
        action: "begin" | "apply" | "undo",
        call: ToolCallRef,
        context: Context,
        summary?: string,
        id?: string,
        transformation?: string,
    ): Promise<string>;
    /** Review one npm extension with the owner before installing, updating or removing it. */
    npmExtension?(
        spec: string,
        action: "install" | "update" | "remove",
        call: ToolCallRef,
        context: Context,
        transformation?: string,
    ): Promise<string>;
    /** Depth, `depBuilder` on only: build one extension on this machine, with the owner's cards (`dep-builder.ts`). */
    buildExtension?(
        spec: string,
        action: "install" | "update" | undefined,
        call: ToolCallRef,
        context: Context,
    ): Promise<string>;
    /**
     * List installed drop-ins or ask the owner to turn off an exact set. Only actual activations join a transformation.
     * @since 1.0.0
     * @experimental
     */
    manageExtensions?(
        action: "list" | "disable",
        target: { members?: readonly string[]; transformation?: string },
        call: ToolCallRef,
        context: Context,
    ): Promise<string>;
    /** Change enabled drop-ins together. None on a server that cannot keep such a change whole. */
    stageGroup?(
        target:
            string | { schema: "group-2"; members: readonly string[]; helpers: readonly string[] },
        action: "begin" | "apply" | "undo",
        call: ToolCallRef,
        context: Context,
        summary?: string,
    ): Promise<string>;
    /**
     * Change a whole app with 1 card (design §2.4, §2.7, §2.9: `kind: "change"`). `app` names it; `file` stands for its
     * app, which the host finds (a module in no app is an app of 1). None on a server that cannot keep a change whole.
     */
    changeApp?(
        input: {
            action: "begin" | "apply" | "undo" | "off";
            app?: string;
            file?: string;
            summary?: string;
        },
        call: ToolCallRef,
        context: Context,
    ): Promise<string>;
    /** Earlier turns of a tool call's own session (`app/transcript-recall-api.ts`). */
    readonly transcriptRecall: TranscriptRecall;
    readonly cards: CardsApi;
    readonly relay: RelayApi;
    /**
     * Text from elsewhere made safe for Pi to read (`fence.ts`): `quoted` gives one line, cut to `max`, without
     * invisible characters or any tag, in quotes it cannot close; `defang` keeps the lines, but no closing tag survives,
     * for text put between tags of your own. Tell Pi in the same place that it is data.
     */
    readonly text: { quoted(text: string, max?: number): string; defang(text: string): string };
    /** The thinking levels, lowest first, as a model and a session name them. */
    readonly thinkingLevels: readonly ModelThinkingLevel[];
    /** The extension gallery, for the owner's live request (`app/gallery-api.ts`). */
    readonly gallery: Gallery;
    /** Updates of Pi Pocket itself, for the owner's live request or their own setting (`app/updates-api.ts`). */
    readonly updates: Updates;
    /** The names of the tools that the modules that are on install now, built-in and drop-in. */
    toolNames(): string[];
    /** Places inside a session's folder (`folder-places.ts`), looked at in a helper. @experimental @since 1.0.0 */
    readonly folderPlaces: FolderPlaces;
    /** Depth, `depBuilder` on only (`dep-native.ts`): a module's checked native addon; `web` names the module. */
    loadNativeAddon?: import("../../types/pocket.d.ts").Host["loadNativeAddon"];
    /** Depth, `universalKnots` on only (`knot-mesh.ts`). */
    readonly knots?: import("../../types/pocket.d.ts").Host["knots"];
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
    createSession(request: {
        cwd: string;
        title?: string;
        place?: string;
    }): Promise<{ id: number }>;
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
    /** This drop-in's managed collections. Only live, authorized requests or tool calls. */
    records: import("../../types/pocket.d.ts").Web["records"];
    saveRecords: import("../../types/pocket.d.ts").Web["saveRecords"];
    readonly sharing: import("../../types/pocket.d.ts").Web["sharing"];
    adoptRecords: import("../../types/pocket.d.ts").Web["adoptRecords"];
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
    client(
        entry: string,
        options?: { access?: WebAccess; transcript?: true; editor?: true; screens?: true },
    ): void;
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
    onDispose(dispose: (reason: "reload" | "off" | "stop") => unknown): void;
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
    provide(service: object, options?: { capability: string }): void;
    /** The service a module that is on offers now, or undefined. Ask again each time: a reload replaces it. */
    use(module: string): unknown;
    use<T>(module: string): T | undefined;
    /** Hear when a module's service comes, changes, or goes. Returns how to stop; it stops when this version goes. */
    onService(module: string, listener: () => void): () => void;
    /**
     * Declare the module's settings, while it loads: core keeps the owner's values and shows them in Extensions. Whoever
     * the browser module is for may read them, without secrets; `access` keeps them to fewer, and never opens them to more.
     */
    settings(fields: readonly SettingField[], options?: { access?: WebAccess }): void;
    /** Declare non-secret browser preferences, kept separately for each person with access to the client. */
    preferences(fields: readonly (SettingField & { secret?: false })[]): void;
    /** A setting's value now: the owner's, or its default. */
    setting(name: string): SettingValue | undefined;
    /** Hear when the owner changes the module's settings. Returns how to stop; it stops when this version goes. */
    onSettings(listener: () => void): () => void;
    /** Depth, `ownedStores` on only (`owned-store-web.ts`). Absent while the flag is off. */
    store?: import("../../types/pocket.d.ts").Web["store"];
    /** Depth, `agentFacets` on only (`agent-facet-web.ts`). Absent while the flag is off. */
    agentFacet?: import("../../types/pocket.d.ts").Web["agentFacet"];
    agentRpc?: import("../../types/pocket.d.ts").Web["agentRpc"];
    /** Depth, `universalKnots` on only (`knot-web.ts`). Absent while the flag is off. */
    defineKnotType?: import("../../types/pocket.d.ts").Web["defineKnotType"];
    defineKnotInterface?: import("../../types/pocket.d.ts").Web["defineKnotInterface"];
    knots?: import("../../types/pocket.d.ts").Web["knots"];
    /** Beta 5: 1 data API (`data-web.ts`). A stub that refuses with `feature_unavailable` until Track A1 lands it. */
    readonly data: import("../../types/pocket.d.ts").Web["data"];
    /** Beta 5: `host.loadNativeAddon(web, name)` for this module; `feature_unavailable` with no machine builds. */
    native: import("../../types/pocket.d.ts").Web["native"];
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
