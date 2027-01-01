/**
 * One conversation's shared live view: the committed Pi Durable view plus Pi Pocket's own documents, projected into
 * small updates for every browser tab attached to it, and who is here and typing (memory only).
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
    AgentState,
    Conversation,
    ConversationId,
    ConversationView,
    ConversationWatch,
    EntryRecord,
    InboxItem,
    InboxState,
    LiveState,
    UsageState,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { Head } from "./branches.ts";
import type { User } from "./config.ts";
import {
    type ArtifactMeta,
    ArtifactsDoc,
    AuthorsDoc,
    ChatDoc,
    type ChatMessage,
    type Decision,
    DecisionsDoc,
    type Goal,
    GoalDoc,
    HeldDoc,
    type HeldMessage,
    LinkedSessionPeersDoc,
    type Notes,
    NotesDoc,
    type Pin,
    PinsDoc,
    PlanDoc,
    PlanDraftDoc,
    type PrWatch,
    ReactionsDoc,
    type Schedule,
    ScheduleDoc,
    type SubagentRecord,
    STOPPED,
    SubagentsDoc,
    SurfacesDoc,
    type Turns,
    TurnsDoc,
    WatchDoc,
} from "./docs.ts";
import { COMMAND_ENTRY, SHELL_ENTRY } from "./entry-format.ts";
import { describe } from "./errors.ts";
import { presentationOptions, queuePresentation } from "./entry-presentation.ts";
import { agentInfo } from "./models.ts";
import { agentRole } from "./agent-facet-rpc.ts";
import {
    type ClientBlock,
    type ClientEntry,
    type ClientLive,
    type ClientLiveUpdate,
    entryText,
    FIRST_ROWS,
    firstEntries,
    lightEntry,
    liveMessageDelta,
    PEEK_LINES,
    type PeekLine,
    peekLines,
    projectEntry,
    projectLimit,
    projectLive,
    projectStats,
    sharedEntry,
    sharedLive,
    turnStart,
} from "./projection.ts";
import { describeRepeat } from "./when.ts";
import type { Surface } from "./surfaces/types.ts";
import { viewOf } from "./surfaces/view.ts";
import { fingerprint } from "../../web/text-hash.js";

const context = BACKGROUND_CONTEXT;

/** The documents a room shows besides the transcript. A commit to one of them updates the rooms that show it. */
export const ROOM_DOCS = new Set(
    [
        AuthorsDoc,
        ArtifactsDoc,
        SubagentsDoc,
        ChatDoc,
        ReactionsDoc,
        PinsDoc,
        NotesDoc,
        TurnsDoc,
        DecisionsDoc,
        PlanDoc,
        PlanDraftDoc,
        ScheduleDoc,
        GoalDoc,
        WatchDoc,
        LinkedSessionPeersDoc,
        HeldDoc,
        SurfacesDoc,
    ].map((doc) => doc.definition.kind),
);
/** A typing indicator lasts this long unless the browser renews it. */
const TYPING_MS = 6000;
/** Peek tiles change at most this often: they are glanced at, and a streaming answer changes every 90 ms. */
const PEEK_MS = 1000;
/** Entries read from the end of a session for its peek tile: enough to find the results of the calls it shows. */
const PEEK_ENTRIES = PEEK_LINES * 3;
/** How often an open view looks at its folder's branch, for one switched outside the app while the session is quiet. */
const HEAD_MS = 3000;
/** How long a view that opens waits for its folder's branch. */
const HEAD_WAIT_MS = 300;
/** How much of a waiting call's command and reason a tile gets: the tile allows only short commands anyway. */
const PEEK_SUBJECT = 500;
const PEEK_REASON = 300;
/**
 * How much of a waiting message the queue gets: its row shows one line. A long paste or a batch of subagents' reports
 * can be megabytes, which every open tab would download each time the queue changes.
 */
const QUEUED_TEXT = 500;

/** What a peek tile shows of a session: its last steps, the subagents at work there, and the calls waiting. */
export type PeekSummary = {
    conversationId: ConversationId;
    lines: PeekLine[];
    /** The session's subagents at work now, newest asked first: a tile says what each does from its own peek. */
    agents: {
        name: string;
        conversationId: ConversationId;
        asked?: string;
        askedAt?: number;
    }[];
    approvals: {
        id: string;
        conversationId: ConversationId;
        tool: string;
        subject: string;
        reason: string;
        requestedBy?: string;
        /** An extension's question (`host.ask`): answered on its card, where its fields are. */
        form?: true;
        /** Only the owner's app change card can turn on a new drop-in. */
        customization?: true;
    }[];
};

/** How much of a message's text `userMessages` sends: enough to show, and to cut where the browser wants. */
const USER_MESSAGE_TEXT = 4000;

/** One browser tab's event stream. */
export interface Client {
    readonly id: string;
    readonly user: User;
    /** The conversation this tab watches; cleared when the person may not (or no longer may) see it. */
    conversationId: ConversationId | undefined;
    send(event: string, data: unknown): void;
    /** End this tab's connection, for someone who was removed. */
    close?(): void;
    /** False while the tab is hidden: the person is away, and push notifications may reach them. */
    visible?: boolean;
    /**
     * The tab runs in an embedder that shows notifications itself (`web/host.js`): Web Push
     * cannot reach it, so the server sends it each notification over this connection, as this
     * event. A page from before 0.28.0-beta.7, still open after an update, hears `desktop-notify`.
     */
    readonly embedder?: "embedder-notify" | "desktop-notify";
    /** Entries this client has, so updates carry only new ones. */
    readonly sentEntries: Set<number>;
    orderKey: string;
    /** How many ids the order this tab has holds (`orderKey`), for an update that sends only the ones after them. */
    orderCount?: number;
    /** The JSON of each slow-changing view field this client last got, so updates repeat only those that changed. */
    sentFields?: Map<string, string>;
    /**
     * What the tab's code understands of updates (`PROTOCOL` in `web/store.js`): 2 keeps the queue an update leaves out;
     * 3 also takes the live message as what changed (`liveMessageDelta`); 4 also takes a full view with only the newest
     * entries (`firstEntries`); 5 also takes them light at first (`lightEntry`), whole in the update after. A tab below
     * 3 gets the whole live message with each update; older code, which names none, also gets the queue.
     */
    readonly protocol?: number;
    /** The blocks of the live message this tab has, for protocol 3: undefined when it has none. */
    liveBlocks?: ClientBlock[];
    /**
     * What a tab of protocol 6 kept of the session it opens, from an earlier visit or before a reconnect (`haveOf` in
     * `web/view-cache.js`): the first `count` ids of the order, which join to `key` (`fingerprint`), and the entries from
     * `from` to `count` whole, as a server of build `build` (`serverBuild`) sent them. Its first full view (`Room.push`)
     * then leaves those out, with that part of the order. Used once, then cleared.
     */
    have?: { from: number; count: number; key: string; build: string };
    /**
     * This connection, apart from others of the same tab id: a duplicated browser tab keeps the id, and a reconnect
     * briefly overlaps the old connection. Sent in `hello`; peek lists name it.
     */
    readonly connection: string;
    /** A Web tab that can resume an app change across a reload and answer a readiness probe. */
    readonly appTab?: string;
    /** Other sessions this tab shows as peek tiles on screen now; each gets `peek` events (`PocketApp.setPeeks`). */
    peeks?: Set<ConversationId>;
    /** The number of the last peek list taken, so one that arrives late does not undo a newer one. */
    peekSeq?: number;
    /** The number of the last switch taken (`PocketApp.switchTo`), so one that arrives late does not undo a newer one. */
    switchSeq?: number;
    /** Counts the times the tab entered a session: a room that opens after a later switch is not entered. */
    visit?: number;
    /** This tab shows the subagents board: it gets every subagent with each session list (`PocketApp.setBoard`). */
    board?: boolean;
    /** The number of the last board request taken, so one that arrives late does not undo a newer one. */
    boardSeq?: number;
    /** The JSON of the subagents this tab's board last got, so an unchanged list is not sent again. */
    boardSent?: string;
    /** The JSON of the session list this tab last got, so an unchanged list is not sent again. */
    sessionsSent?: string;
    /**
     * This tab's PiP panel, while open: a view of PiP's conversation beside the one the tab shows, which reaches the tab
     * as `pipview` events (`PocketApp.setPip`).
     */
    pip?: Client;
    /** The number of the last PiP panel request taken, so one that arrives late does not undo a newer one. */
    pipSeq?: number;
    /** The JSON of the PiP state this tab last got (`pip` events), so an unchanged one is not sent again. */
    pipSent?: string;
    /** The JSON of the usage providers this tab last got (`usage` events, the owner's only), so an unchanged one is not sent again. */
    usageSent?: string;
}

export type TypingPlace = "chat" | "pi";

export type Person = {
    id: string;
    name: string;
    role: string;
    tabs: number;
    typing?: TypingPlace;
    away?: boolean;
};

/** The subagents with a report on its way: waiting in the outbox, or in the batch sent and still queued. */
export function reportingOf(
    doc:
        | {
              outbox?: readonly { name: string }[];
              sending?: { reports: readonly { name: string }[] };
          }
        | null
        | undefined,
): Set<string> {
    return new Set(
        [...(doc?.outbox ?? []), ...(doc?.sending?.reports ?? [])].map((report) => report.name),
    );
}

/**
 * What a waiting message says: its own text, which comes first, not the files it mentions (text parts after it) or the
 * images it carries. A message of images alone says how many.
 */
function queuedText(content: unknown): string {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    const parts = content as ({ type?: unknown; text?: unknown } | null)[];
    const text = parts.find((part) => part?.type === "text" && typeof part.text === "string")
        ?.text as string | undefined;
    const images = parts.filter((part) => part?.type === "image").length;

    // A blank text says nothing: a message of it and images says how many.
    if (text?.trim() || images === 0) {
        return text ?? "";
    }

    return images === 1 ? "1 image" : `${images} images`;
}

/** The start of `text`, at most `QUEUED_TEXT` characters, ending with "…" when it is cut, and never inside a character. */
function cutQueued(text: string): string {
    if (text.length <= QUEUED_TEXT) {
        return text;
    }

    const end = /[\uD800-\uDBFF]/.test(text[QUEUED_TEXT - 1] ?? "") ? QUEUED_TEXT - 1 : QUEUED_TEXT;

    return `${text.slice(0, end)}…`;
}

/**
 * The subagents a message of reports carries (`extensions/subagents.ts` joins those that arrive together into one), or
 * undefined for any other message. Read from the whole text: the queue gets only its start.
 */
function reportNames(text: string): string[] | undefined {
    // Only a message that starts with a report is one: a person's own may begin "[subagent " too.
    if (!/^\[subagent \S+ (?:answered|failed|stalled|stopped)/.test(text)) {
        return undefined;
    }

    return [
        ...new Set(
            [...text.matchAll(/\[subagent (\S+) (?:answered|failed|stalled|stopped)/g)].map(
                (match) => match[1]!,
            ),
        ),
    ];
}

/** Whether a subagent failed (not stopped), and a person dealt with that failure: the one it has now. */
function failureDealtWith(record: SubagentRecord): boolean {
    return (
        record.failed === true &&
        record.error !== STOPPED &&
        record.dealtAt !== undefined &&
        record.dealtAt === (record.answeredAt ?? 0)
    );
}

/** The time of the newest thing a subagent did: asked, or answered (or failed to). */
export const newestOf = (record: SubagentRecord): number =>
    Math.max(record.askedAt ?? 0, record.answeredAt ?? 0);

/** Whether a person hid a subagent from its parent's bar, and it did nothing since. */
function hidden(record: SubagentRecord): boolean {
    return record.hiddenAt !== undefined && newestOf(record) <= record.hiddenAt;
}

/**
 * The model a subagent runs on, as its row shows it: the model's name (its id when the model is not known here), its
 * thinking level, and `other` when it is not the model of the conversation that started it.
 */
export type SubagentModel = { name: string; thinking?: string; other?: true };

/**
 * One subagent as the web app shows it, in its parent's subagents bar and on the subagents board: what it was asked and
 * when, whether it works, and how it ended (`stopped` is a `failed` that was stopped; `dealt`, a failure a person
 * dealt with, which needs nobody now), whether a person hid it from the bar (`hidden`), and the model it runs on
 * (`runsOn`).
 */
export function subagentView(
    name: string,
    record: SubagentRecord,
    busy: boolean,
    reporting: boolean,
    limited?: number,
    runsOn?: SubagentModel,
) {
    return {
        name,
        conversationId: record.conversationId,
        busy,
        ...(runsOn === undefined ? {} : { runsOn }),
        // Its request waits for its provider's limit to clear: when the next request goes out.
        ...(limited === undefined ? {} : { limited }),
        ...(record.asked === undefined ? {} : { asked: record.asked }),
        ...(record.askedAt === undefined ? {} : { askedAt: record.askedAt }),
        ...(record.answeredAt === undefined ? {} : { answeredAt: record.answeredAt }),
        ...(record.failed === true ? { failed: true } : {}),
        ...(record.failed === true && record.error === STOPPED ? { stopped: true } : {}),
        ...(record.failed === true && record.error !== undefined && record.error !== STOPPED
            ? { error: record.error }
            : {}),
        ...(failureDealtWith(record) ? { dealt: true } : {}),
        ...(hidden(record) ? { hidden: true } : {}),
        ...(reporting ? { reporting: true } : {}),
    };
}

/**
 * A conversation's view as a room keeps it: Pi Durable's view, with the active transcript in place of the view's window
 * of the newest entries.
 */
export type ActiveView = Omit<ConversationView, "entries" | "before"> & {
    /** The active transcript, as `Conversation.context()` reads it: the head marker, then the entries from its head on. */
    readonly entries: readonly EntryRecord[];
};

/** The view of one conversation, shared by every client attached to it. */
export class Room {
    readonly id: ConversationId;
    readonly clients = new Set<Client>();
    /** Tabs that show this session as a peek tile. They are not here: they get only `peek` events, and no presence. */
    readonly peekers = new Set<Client>();
    /** Workspace readers get prose only. They are not here, reading chat, typing or suppressing notifications. */
    readonly panes = new Map<Client, () => boolean>();
    /** The JSON of the peek each peeker last got, so an unchanged tile is not sent again. */
    readonly #peekSent = new WeakMap<Client, string>();
    #peekTimer: NodeJS.Timeout | undefined;
    readonly #app: PocketApp;
    #view: ActiveView | undefined;
    #watch: ConversationWatch | undefined;
    #timer: NodeJS.Timeout | undefined;
    #closeTimer: NodeJS.Timeout | undefined;
    #headTimer: NodeJS.Timeout | undefined;
    readonly #projected = new Map<number, ClientEntry | null>();
    /** The live run as tabs get it, projected once for each state of it, not once for each tab. */
    #live: { from: LiveState | undefined; limit: string; projected: ClientLive } | undefined;
    /** Each waiting message's text for the queue, and the subagents it reports from: what it says does not change. */
    readonly #queued = new Map<number, { text: string; reports: string[] | undefined }>();
    authors: Record<string, string> = {};
    artifacts: Record<string, ArtifactMeta> = {};
    /** The last version number of each deleted artifact: cards that name one say it was deleted. */
    artifactsEnded: Record<string, number> = {};
    subagents: Record<string, SubagentRecord> = {};
    /** The conversation's surfaces (`surfaces/`): each tab gets them projected for its person. */
    surfaces: Record<string, Surface> = {};
    /** The subagents whose reports are on their way to this conversation: waiting, or sent and still queued. */
    #reporting = new Set<string>();
    /** Why their reports wait, while a spend limit holds them back. */
    #held: string | undefined;
    chat: ChatMessage[] = [];
    reactions: Record<string, Record<string, string[]>> = {};
    pins: Pin[] = [];
    notes: Notes = { text: "", rev: 0 };
    turns: Turns = { on: false, asks: [] };
    decisions: Record<string, Decision> = {};
    plan: { on: boolean; by?: string; at?: number } = { on: false };
    #planRev = 0;
    schedules: Record<string, Schedule> = {};
    /** The messages a Stop held out of the queue, in their order. */
    held: HeldMessage[] = [];
    goal: Goal | undefined;
    watch: PrWatch | undefined;
    /** The sessions this one knows by an address (`linked-sessions.ts`): whom each linked session's message is from. */
    peers: Record<string, number> = {};
    /** Who is typing where, by user id. Memory only: it means nothing after a restart. */
    readonly #typing = new Map<string, { where: TypingPlace; timer: NodeJS.Timeout }>();
    parent: { id: ConversationId; title: string } | undefined;
    subagentName: string | undefined;

    constructor(app: PocketApp, id: ConversationId) {
        this.#app = app;
        this.id = id;
    }

    async open(conversation: Conversation): Promise<void> {
        try {
            await this.#open(conversation);
        } catch (error) {
            // A room that failed to open follows nothing: a retry opens its own watch.
            void this.#watch?.stop();
            this.#watch = undefined;

            throw error;
        }
    }

    async #open(conversation: Conversation): Promise<void> {
        const watch = await conversation.watch(context);

        this.#watch = watch;
        // Read after the watch starts: what lands between the two comes again as the window's appends.
        this.#view = {
            conversation: watch.value.conversation,
            docs: watch.value.docs,
            entries: (await conversation.context(context)).entries,
        };
        watch.start(async (call) => {
            if (call.kind === "value") {
                await this.#follow(conversation, call.value);
            }
        });
        const harness = this.#app.harness;

        this.authors = {
            ...((await harness.snapshot(AuthorsDoc, this.id, context))?.entries ?? {}),
        };
        const artifacts = await harness.snapshot(ArtifactsDoc, this.id, context);

        this.artifacts = { ...(artifacts?.items ?? {}) } as Record<string, ArtifactMeta>;
        this.artifactsEnded = { ...(artifacts?.ended ?? {}) };
        this.surfaces = {
            ...((await harness.snapshot(SurfacesDoc, this.id, context))?.items ?? {}),
        };
        const subagents = await harness.snapshot(SubagentsDoc, this.id, context);

        this.subagents = { ...(subagents?.agents ?? {}) } as Record<string, SubagentRecord>;
        this.#reporting = reportingOf(subagents);
        this.#held = subagents?.held;
        this.chat = [
            ...((await harness.snapshot(ChatDoc, this.id, context))?.messages ?? []),
        ] as ChatMessage[];
        this.reactions = {
            ...((await harness.snapshot(ReactionsDoc, this.id, context))?.entries ?? {}),
        };
        this.pins = [
            ...((await harness.snapshot(PinsDoc, this.id, context))?.items ?? []),
        ] as Pin[];
        this.notes = {
            ...((await harness.snapshot(NotesDoc, this.id, context)) ?? { text: "", rev: 0 }),
        };
        const owner = this.#view.conversation.owner;
        // Take turns belongs to the session: a subagent's view shows (and follows) its session's.
        const root = owner === undefined ? this.id : this.#app.rootOf(owner.conversationId);

        this.turns = {
            ...((await harness.snapshot(TurnsDoc, root, context)) ?? { on: false, asks: [] }),
        } as Turns;
        this.decisions = {
            ...((await harness.snapshot(DecisionsDoc, this.id, context))?.calls ?? {}),
        };
        this.plan = { ...((await harness.snapshot(PlanDoc, this.id, context)) ?? { on: false }) };
        this.#planRev = (await harness.snapshot(PlanDraftDoc, this.id, context))?.rev ?? 0;
        this.schedules = {
            ...((await harness.snapshot(ScheduleDoc, this.id, context))?.items ?? {}),
        };
        this.held = [...((await harness.snapshot(HeldDoc, this.id, context))?.items ?? [])];
        this.goal = (await harness.snapshot(GoalDoc, this.id, context))?.goal;
        this.watch = (await harness.snapshot(WatchDoc, this.id, context))?.watch;
        this.peers = {
            ...((await harness.snapshot(LinkedSessionPeersDoc, this.id, context))?.peers ?? {}),
        };

        if (owner !== undefined) {
            const siblings =
                (await harness.snapshot(SubagentsDoc, owner.conversationId, context))?.agents ?? {};

            this.subagentName = Object.entries(siblings).find(
                ([, record]) => record.conversationId === this.id,
            )?.[0];
            this.parent = {
                id: owner.conversationId,
                title: await this.#app.conversationTitle(owner.conversationId),
            };
        }

        // Every update reads the branch; this catches a switch made in a terminal while nothing else changes. Started
        // last, so a room that failed to open leaves no timer behind.
        // A folder that answers slowly does not hold the view: its branch comes with a later update.
        await Promise.race([
            this.#app.workspace.refreshHead(this.#app.cwdOf(this.id)),
            new Promise((resolve) => setTimeout(resolve, HEAD_WAIT_MS).unref()),
        ]);
        this.#headTimer = setInterval(() => void this.#readHead(), HEAD_MS);
        this.#headTimer.unref();
    }

    setDoc(kind: string, value: Record<string, unknown> | null): void {
        if (kind === ChatDoc.definition.kind) {
            // Chat goes out on its own: new messages only, without resending the view. An activity line repeated soon
            // keeps its place and takes the new time (`addActivity`): it goes again, and tabs replace their copy.
            const messages = [...((value?.messages as ChatMessage[]) ?? [])];
            const known = new Map(this.chat.map((message) => [message.id, message.at]));
            const added = messages.filter((message) => known.get(message.id) !== message.at);

            this.chat = messages;

            if (added.length > 0) {
                for (const client of this.clients) {
                    client.send("chat", { conversationId: this.id, messages: added });
                }
            }

            return;
        }

        if (kind === NotesDoc.definition.kind) {
            this.notes = { ...((value as Notes | null) ?? { text: "", rev: 0 }) };

            for (const client of this.clients) {
                client.send("notes", { conversationId: this.id, ...this.notes });
            }

            return;
        }

        if (kind === ReactionsDoc.definition.kind) {
            this.reactions = { ...((value?.entries as Room["reactions"]) ?? {}) };
        } else if (kind === PinsDoc.definition.kind) {
            this.pins = [...((value?.items as Pin[]) ?? [])];
        } else if (kind === TurnsDoc.definition.kind) {
            this.turns = { on: false, asks: [], ...((value as Turns | null) ?? {}) };
        } else if (kind === DecisionsDoc.definition.kind) {
            this.decisions = { ...((value?.calls as Record<string, Decision>) ?? {}) };
        } else if (kind === PlanDoc.definition.kind) {
            this.plan = { on: false, ...((value as Room["plan"] | null) ?? {}) };
        } else if (kind === PlanDraftDoc.definition.kind) {
            this.#planRev = Number(value?.rev ?? 0);
        } else if (kind === ScheduleDoc.definition.kind) {
            this.schedules = { ...((value?.items as Record<string, Schedule>) ?? {}) };
        } else if (kind === HeldDoc.definition.kind) {
            this.held = [...((value?.items as HeldMessage[] | undefined) ?? [])];
        } else if (kind === GoalDoc.definition.kind) {
            this.goal = (value?.goal as Goal | undefined) ?? undefined;
        } else if (kind === WatchDoc.definition.kind) {
            this.watch = (value?.watch as PrWatch | undefined) ?? undefined;
        } else if (kind === LinkedSessionPeersDoc.definition.kind) {
            this.peers = { ...((value?.peers as Record<string, number>) ?? {}) };
        } else if (kind === SurfacesDoc.definition.kind) {
            this.surfaces = { ...((value?.items as Record<string, Surface>) ?? {}) };
        }

        if (kind === AuthorsDoc.definition.kind) {
            const before = this.authors;

            this.authors = { ...((value?.entries as Record<string, string>) ?? {}) };

            // Who wrote an entry decides only whether a `userPrefix` matches it: with none registered, nothing shows
            // differently. Otherwise only the entries whose author changed project again.
            if (this.#app.webs.presentations().prefixes.length > 0) {
                const changed = new Set<number>();

                for (const id of new Set([...Object.keys(before), ...Object.keys(this.authors)])) {
                    if (before[id] !== this.authors[id]) {
                        changed.add(Number(id));
                    }
                }

                if (changed.size > 0) {
                    this.#reprojectEntries(changed);
                }
            }
        } else if (kind === ArtifactsDoc.definition.kind) {
            this.artifacts = { ...((value?.items as Record<string, ArtifactMeta>) ?? {}) };
            this.artifactsEnded = { ...((value?.ended as Record<string, number>) ?? {}) };
        } else if (kind === SubagentsDoc.definition.kind) {
            this.subagents = { ...((value?.agents as Record<string, SubagentRecord>) ?? {}) };
            this.#reporting = reportingOf(value as Parameters<typeof reportingOf>[0]);
            this.#held = typeof value?.held === "string" ? value.held : undefined;
        }

        this.schedule();
    }

    /** What the folder has checked out, null outside a repository, as last read; reads it again for the next update. */
    #readHead(): Head | null {
        const { workspace } = this.#app;

        // The folder is read in the background: a change shows with the update after.
        void workspace.refreshHead(this.#app.cwdOf(this.id)).then((changed) => {
            if (changed && this.#view !== undefined) {
                this.schedule();
            }
        });

        return workspace.head(this.id) ?? null;
    }

    get value(): ActiveView | undefined {
        return this.#view;
    }

    /**
     * The view's next value: its documents, and the active transcript with the entries the window added. A new head
     * marker (a compaction, a reset), or a window that starts after the newest entry this room has, reads the active
     * transcript again.
     */
    async #follow(conversation: Conversation, view: ConversationView): Promise<void> {
        try {
            const held = this.#view;

            if (held === undefined) {
                return;
            }

            // The head marker leads the transcript and is newer than the entries it keeps: the newest is first or last.
            const newest = Math.max(
                held.entries[0]?.id ?? Number.NEGATIVE_INFINITY,
                held.entries.at(-1)?.id ?? Number.NEGATIVE_INFINITY,
            );
            const added = view.entries.filter((entry) => entry.id > newest);
            let entries = held.entries;

            if (
                (view.before !== undefined && view.before > newest) ||
                added.some((entry) => entry.head !== undefined)
            ) {
                entries = (await conversation.context(context)).entries;
            } else if (added.length > 0) {
                entries = [...held.entries, ...added];
            }

            if (this.#view !== undefined) {
                this.#view = { conversation: view.conversation, docs: view.docs, entries };
                this.schedule();
            }
        } catch (error) {
            // A listener that throws would end the watch: the view keeps what it has, and the next value tries again.
            this.#app.log(`The view of session ${this.id} did not update: ${describe(error)}`);
        }
    }

    /** Coalesce bursts of commits (streaming commits land every 100 ms) into one update per client. */
    schedule(): void {
        this.schedulePeek();

        if (this.#timer !== undefined) {
            return;
        }

        this.#timer = setTimeout(() => {
            this.#timer = undefined;

            for (const client of this.clients) {
                this.push(client, false);
            }

            for (const reader of this.panes.keys()) {
                this.push(reader, false);
            }
        }, 90);
    }

    /** Presentations changed: every entry projects again, and open tabs get the ones that now show differently. */
    reproject(): void {
        this.#reprojectEntries(undefined);
        // The queue is projected with each update (`#inbox`): a waiting input's label changes with the registry even
        // when no committed row does.
        this.schedule();
    }

    /**
     * Project these entries again (every one without `only`). A tab was sent each entry once (`sentEntries`), so one
     * that now shows differently is marked unsent in every tab, and the next update brings it: the browser replaces it
     * by id.
     */
    #reprojectEntries(only: ReadonlySet<number> | undefined): void {
        const view = this.#view;

        if (view === undefined) {
            this.#projected.clear();

            return;
        }

        const changed: number[] = [];

        for (const record of view.entries) {
            const id = record.id as unknown as number;

            if (only !== undefined && !only.has(id)) {
                continue;
            }

            const before = this.#projected.get(id);

            this.#projected.delete(id);

            // Never projected, so never sent: its first projection is already the new one.
            if (before === undefined) {
                continue;
            }

            if (JSON.stringify(before) !== JSON.stringify(this.#entry(record))) {
                changed.push(id);
            }
        }

        if (changed.length === 0) {
            return;
        }

        for (const client of [...this.clients, ...this.panes.keys()]) {
            for (const id of changed) {
                client.sentEntries.delete(id);
            }
        }

        this.schedule();
    }

    #entry(entry: EntryRecord): ClientEntry | null {
        const id = entry.id as unknown as number;
        let projected = this.#projected.get(id);

        if (projected === undefined) {
            projected =
                projectEntry(
                    entry,
                    false,
                    presentationOptions(this.#app.webs.presentations(), this.authors, id),
                ) ?? null;
            this.#projected.set(id, projected);
        }

        return projected;
    }

    /**
     * Send this client what changed since its last update, or everything with `full`. A tab of protocol 4 gets the
     * whole order but, in full, only the entries of the newest rows (`firstEntries`): it asks for earlier ones
     * (`entriesBefore`) as it shows them. A long session's every entry, in one event, made opening it slow. A tab of
     * protocol 5 gets those entries light (`lightEntry`), so the rows show at once, and whole in an update right after:
     * what shows only when a step is opened was most of what it waited for.
     */
    push(client: Client, full: boolean): void {
        const view = this.#view;
        const pane = this.panes.get(client);

        if (view === undefined || (pane && !pane())) {
            return;
        }

        const sentFields = (client.sentFields ??= new Map());

        if (full) {
            client.sentEntries.clear();
            client.orderKey = "";
            sentFields.clear();
            client.liveBlocks = undefined;
        }

        const projected = this.#projectedEntries(view.entries);
        const order = projected.map((entry) => entry.id);
        // What the tab kept from before, when it is what this server would send it: those entries count as sent.
        const kept = full ? this.#kept(client, order) : 0;
        const from = full && (client.protocol ?? 1) >= 4 ? firstEntries(projected) : 0;
        const light = !pane && full && (client.protocol ?? 1) >= 5;
        const entries: ClientEntry[] = [];
        let partial = false;

        projected.forEach((entry, index) => {
            if (client.sentEntries.has(entry.id)) {
                return;
            }

            // One before the newest rows is the tab's to ask for: it is not sent with a later update either.
            if (index < from) {
                client.sentEntries.add(entry.id);

                return;
            }

            const lighter = light ? lightEntry(entry) : null;

            // A light one is not counted as sent: the next update brings it whole.
            if (lighter === null) {
                client.sentEntries.add(entry.id);
            } else {
                partial = true;
            }

            entries.push(
                client.user.role === "owner" ? (lighter ?? entry) : sharedEntry(lighter ?? entry),
            );
        });

        // That update goes at once, after the rest of what a tab gets as it opens the session (`PocketApp.attach`).
        if (partial) {
            setImmediate(() => {
                if (this.clients.has(client)) {
                    this.push(client, false);
                }
            });
        }

        const orderKey = order.join(",");
        const orderChanged = orderKey !== client.orderKey;
        // A tab of protocol 6 that has the start of the order gets the rest of it, with `orderFrom` where it goes on:
        // what it kept (`have`), or, in an update, the order it had when entries were only added. A long session's order
        // has thousands of ids, and every entry added sent them all again.
        const goesOn =
            kept > 0
                ? kept
                : !full &&
                    (client.protocol ?? 1) >= 6 &&
                    client.orderKey !== "" &&
                    orderKey.startsWith(`${client.orderKey},`)
                  ? (client.orderCount ?? 0)
                  : 0;
        const orderPart =
            goesOn > 0 ? { order: order.slice(goesOn), orderFrom: goesOn } : { order };

        client.orderKey = orderKey;
        client.orderCount = order.length;

        // Do not build or send approvals, surfaces, tool output, queue, people or other session controls for a reader.
        if (pane) {
            client.send("view", {
                full,
                conversation: { id: this.id },
                entries: entries.map((entry) => this.#paneEntry(entry)),
                ...(orderChanged || full ? orderPart : {}),
                live: this.#liveFor(client, view.docs["pi.live"] as LiveState | undefined, true),
            });

            return;
        }

        const agentState = (view.docs["pi.agent"] ?? {}) as AgentState;
        const inbox = (view.docs["pi.inbox"] ?? { items: [] }) as unknown as InboxState;
        // These grow with the session (authors has one item per message) but rarely change: streaming sends an update
        // every 90 ms, which would repeat them all each time. Send each only when it differs from what this client has.
        const queue = this.#inbox(inbox.items);
        const fields: Record<string, unknown> = {
            // A turn's updates would repeat it every 90 ms, and a waiting paste or batch of reports can be large.
            inbox: queue,
            artifacts: Object.entries(this.artifacts).map(([id, meta]) => ({
                id,
                title: meta.title,
                type: meta.type,
                ...(meta.group === undefined ? {} : { group: meta.group }),
                ...(meta.kind === undefined ? {} : { kind: meta.kind }),
                versions: meta.versions.map((version) => {
                    const assetCount = Object.keys(version.assets ?? {}).length;

                    return {
                        version: version.version,
                        size: version.size,
                        createdAt: version.createdAt,
                        ...(assetCount > 0 ? { assets: assetCount } : {}),
                    };
                }),
            })),
            artifactsEnded: this.artifactsEnded,
            subagents: Object.entries(this.subagents).map(([name, record]) => {
                const ask = this.#app.approvals
                    .forConversation(record.conversationId)
                    .find((review) => !review.ownerOnly || client.user.role === "owner");

                return {
                    ...subagentView(
                        name,
                        record,
                        this.#app.isBusy(record.conversationId),
                        this.#reporting.has(name),
                        this.#app.limits.waitFor(Number(record.conversationId))?.until,
                        this.#app.subagentModel(record.conversationId),
                    ),
                    ...(ask === undefined
                        ? {}
                        : {
                              waiting: true,
                              approval: { tool: ask.tool, subject: ask.subject.slice(0, 200) },
                          }),
                };
            }),
            // Reports on their way that a spend limit holds back, and why: the subagents bar says so.
            subagentsHeld: this.#reporting.size > 0 ? (this.#held ?? null) : null,
            linkedReportsHeld: this.#app.linkedSessions.heldFor(this.id) ?? null,
            authors: this.authors,
            // The session each linked session's message is from, by its address: only those this person may open.
            linkedPeers: Object.fromEntries(
                Object.entries(this.peers).filter(([, id]) =>
                    this.#app.canSee(client.user, id as unknown as ConversationId),
                ),
            ),
            reactions: this.reactions,
            pins: this.pins,
            turns: this.turns,
            decisions:
                client.user.role === "owner"
                    ? this.decisions
                    : Object.fromEntries(
                          Object.entries(this.decisions).filter(
                              ([, decision]) => !decision.ownerOnly,
                          ),
                      ),
            plan: this.#planRev ? { ...this.plan, draft: { rev: this.#planRev } } : this.plan,
            schedules: Object.values(this.schedules)
                .sort((a, b) => a.next - b.next)
                // `every` and `zone` as data too, for the Schedules sheet's editor, and `version`, which each edit
                // changes (a pause does not), so a save made from an older copy is refused instead of undoing that edit.
                .map((schedule) => {
                    const {
                        id,
                        text,
                        next,
                        every,
                        zone,
                        by,
                        runs,
                        createdAt,
                        revision,
                        paused,
                        skipped,
                        skippedAt,
                        compactBefore,
                    } = schedule;
                    const held =
                        paused === undefined
                            ? this.#app.schedules.held(this.id, schedule)
                            : undefined;

                    return {
                        id,
                        version: String(revision ?? 0),
                        text,
                        next,
                        ...(every === undefined ? {} : { repeat: describeRepeat(every), every }),
                        zone,
                        ...(by === undefined ? {} : { by }),
                        runs,
                        ...(skipped === undefined ? {} : { skipped, skippedAt }),
                        createdAt,
                        ...(paused === undefined ? {} : { paused: paused.at, pausedBy: paused.by }),
                        ...(held === undefined ? {} : { held }),
                        ...(compactBefore === true ? { compactBefore } : {}),
                    };
                }),
            // What a Stop held: each message's start and who wrote it, as the queue shows them.
            held: this.held.map((item) => ({
                key: item.key,
                mode: item.mode,
                ...(item.by === undefined ? {} : { by: item.by }),
                text: cutQueued(queuedText(item.content)),
            })),
            // The branch is read again with each update, so one Pi or a person switched to shows soon.
            branch: this.#readHead(),
            workspaceUnavailable:
                this.#app.workspaceUnavailable(agentState.cwd ?? this.#app.cwdOf(this.id)) ?? null,
            folderWait: this.#app.folderWaits.of(this.id) ?? null,
            goal:
                this.goal === undefined
                    ? null
                    : {
                          command: this.goal.command,
                          by: this.goal.by,
                          status: this.goal.status,
                          tries: this.goal.tries,
                          max: this.goal.max,
                          ...(this.goal.last === undefined ? {} : { last: this.goal.last }),
                      },
            // The session's PR watch, as its bar shows it.
            watch:
                this.watch === undefined
                    ? null
                    : {
                          number: this.watch.number,
                          url: this.watch.url,
                          title: this.watch.title,
                          status: this.watch.status,
                          checks: this.watch.checks ?? null,
                          sent: this.watch.sent,
                          max: this.watch.max,
                          note: this.watch.note ?? null,
                          // A note with no failed looks says why it waits (someone else drives).
                          errors: this.watch.errors,
                          by: this.watch.by,
                          // Only the owner's comments count: gh cannot push to the repository.
                          ...(this.watch.unchecked === true ? { unchecked: true } : {}),
                      },
        };

        for (const [key, value] of Object.entries(fields)) {
            const json = JSON.stringify(value);

            if (sentFields.get(key) === json) {
                delete fields[key];
            } else {
                sentFields.set(key, json);
            }
        }

        // Surfaces go one by one, each when its revision is new to this tab (a person's typing changes one), and
        // `surfacesGone` names the ones that left: a full view clears what was sent, so it has them all.
        const surfaceChanges = this.#surfaceChanges(client, sentFields);

        if (surfaceChanges.changed !== undefined) {
            fields.surfaces = surfaceChanges.changed;
        }

        if (surfaceChanges.gone !== undefined) {
            fields.surfacesGone = surfaceChanges.gone;
        }

        // Older browser code drops a queue that an update leaves out: it gets the queue with each update, as before.
        if ((client.protocol ?? 1) < 2) {
            fields.inbox = queue;
        }

        client.send("view", {
            full,
            conversation: this.#app.conversationInfo(this, client.user),
            entries,
            ...(orderChanged || full ? orderPart : {}),
            // Last, so that nothing that throws before the send leaves the server thinking the tab has these blocks.
            live: this.#liveFor(client, view.docs["pi.live"] as LiveState | undefined),
            agent: agentInfo(
                this.#app.models,
                agentState,
                this.#app.defaultCwd,
                this.#app.signInNeeded,
            ),
            stats: projectStats(view.docs["pi.usage"] as UsageState | undefined, view.entries),
            clients: [...new Set([...this.clients].map((each) => each.id))].length,
            viewers: [...new Set([...this.clients].map((each) => each.user.name))],
            approvals: this.#app.approvals
                .forConversation(this.id)
                .filter((review) => !review.ownerOnly || client.user.role === "owner"),
            agentRole: this.#agentRoleFor(client),
            ...fields,
        });
    }

    /**
     * The role Pi acts with when this tab's person sends (beta 5 design §3): the agent's cap (`agentRole`, as agent entries
     * get it) with this person as the requester and everyone who can see the session as the audience.
     */
    #agentRoleFor(client: Client): { role: User["role"] } {
        const app = this.#app;
        const role = agentRole(
            {
                requester: () => ({ id: client.user.id, role: client.user.role }),
                audience: (id) =>
                    app.config.users
                        .filter((user) => app.canSee(user, id))
                        .map((user) => ({ id: user.id, role: user.role })),
            },
            this.id,
        )?.role;

        return { role: role ?? client.user.role };
    }

    /** The surfaces this tab has not got at their revision, as its person sees them, and the ones that went since. */
    #surfaceChanges(
        client: Client,
        sent: Map<string, string>,
    ): { changed?: Record<string, ReturnType<typeof viewOf>>; gone?: string[] } {
        const nameOf = (id: string) => this.#app.config.userById(id)?.name ?? "";
        let changed: Record<string, ReturnType<typeof viewOf>> | undefined;
        let gone: string[] | undefined;

        for (const surface of Object.values(this.surfaces)) {
            const shown = viewOf(surface, client.user, nameOf);
            const mark = `${shown.rev}:${JSON.stringify(shown.can)}:${shown.by}`;

            if (sent.get(`surface/${surface.id}`) !== mark) {
                sent.set(`surface/${surface.id}`, mark);
                (changed ??= {})[surface.id] = shown;
            }
        }

        for (const key of sent.keys()) {
            if (key.startsWith("surface/") && !Object.hasOwn(this.surfaces, key.slice(8))) {
                sent.delete(key);
                (gone ??= []).push(key.slice(8));
            }
        }

        return {
            ...(changed === undefined ? {} : { changed }),
            ...(gone === undefined ? {} : { gone }),
        };
    }

    /**
     * How much of the order's start a tab kept (`Client.have`), with its entries from `have.from` on, which then count as
     * sent: 0 when it kept nothing this server would send it now. Only entries a server of this build sent (an entry's
     * projection is this code's: a restart with the same code sends them the same) and an order that still starts with
     * them (no compaction since) count. The rest goes as for any first view: the newest rows' entries the tab lacks, and what is new.
     */
    #kept(client: Client, order: readonly number[]): number {
        const have = client.have;

        client.have = undefined;

        if (
            have === undefined ||
            (client.protocol ?? 1) < 6 ||
            have.build !== this.#app.build ||
            have.count <= 0 ||
            have.count > order.length ||
            have.from > have.count ||
            fingerprint(order.slice(0, have.count).join(",")) !== have.key
        ) {
            return 0;
        }

        for (const id of order.slice(have.from, have.count)) {
            client.sentEntries.add(id);
        }

        return have.count;
    }

    /** The active context's entries as tabs get them, oldest first; the ones tabs do not show are left out. */
    #projectedEntries(records: readonly EntryRecord[]): ClientEntry[] {
        const out: ClientEntry[] = [];

        for (const record of records) {
            const projected = this.#entry(record);

            if (projected !== null) {
                out.push(projected);
            }
        }

        return out;
    }

    /**
     * The active context's entries before `before` (an entry id in it), oldest first: from entry `from`, or those of
     * `rows` rows, with the turn the first is in (`turnStart`); all of them with neither. None when `before` (or `from`)
     * is not in it, as after a compaction: the tab's next update has the new order.
     */
    entriesBefore(
        before: number,
        { rows, from }: { rows?: number; from?: number } = {},
    ): ClientEntry[] {
        const view = this.#view;

        if (view === undefined) {
            return [];
        }

        const projected = this.#projectedEntries(view.entries);
        const end = projected.findIndex((entry) => entry.id === before);

        if (end === -1) {
            return [];
        }

        const earlier = projected.slice(0, end);

        if (from !== undefined) {
            const start = earlier.findIndex((entry) => entry.id === from);

            return start === -1 ? [] : earlier.slice(turnStart(earlier, start));
        }

        return rows === undefined ? earlier : earlier.slice(firstEntries(earlier, rows));
    }

    /**
     * The people's messages in the active context, for extensions (`pocket.messages`): a page of up to `limit`, oldest
     * first, from before the message `before` (or the newest), with the cursor of the page before it, or null at the
     * start. Each text is cut at `USER_MESSAGE_TEXT` characters. Null when `before` is not a message in the context
     * now, as after a compaction, so a stale cursor is not taken for the start.
     */
    userMessages(
        before: number | undefined,
        limit: number,
    ): { messages: ClientEntry[]; before: number | null } | null {
        const view = this.#view;
        // An input stored as a module's own kind is not a person's message: it stays out, as it did before modules
        // could present one. A `pi.user` message a module's prefix matched stays in, and says so (`presentation`).
        const all = (view === undefined ? [] : this.#projectedEntries(view.entries)).filter(
            (entry) =>
                entry.kind === "user" &&
                (entry.presentation === undefined || entry.presentation.prefixed === true),
        );
        const end =
            before === undefined ? all.length : all.findIndex((entry) => entry.id === before);

        if (end === -1) {
            return null;
        }

        const start = Math.max(0, end - limit);

        return {
            messages: all
                .slice(start, end)
                .map((entry) =>
                    entry.kind === "user" && entry.text.length > USER_MESSAGE_TEXT
                        ? { ...entry, text: entry.text.slice(0, USER_MESSAGE_TEXT) }
                        : entry,
                ),
            before: start === 0 ? null : all[start]!.id,
        };
    }

    /** Keep the same order and paging boundaries as the active view, but only the words its public rows can show. */
    #paneEntry(entry: ClientEntry) {
        const { id, kind } = entry;

        if (
            kind === "user" &&
            this.authors[id] !== undefined &&
            !entry.presentation &&
            !entry.text.startsWith("[scheduled] ")
        ) {
            return { id, kind, text: entryText(entry), at: entry.at };
        }

        if (kind === "assistant") {
            return {
                id,
                kind,
                blocks: entry.blocks.filter((block) => block.type === "text"),
                at: entry.at,
            };
        }

        return { id, kind: "other" };
    }

    paneBefore(before: number) {
        return this.entriesBefore(before, { rows: FIRST_ROWS }).map((entry) =>
            this.#paneEntry(entry),
        );
    }

    /** The live run as tabs get it, projected once for each state of it. */
    #projectLive(live: LiveState | undefined): ClientLive {
        // The wait for a provider's limit is not in the run's documents: it comes from the app's limit gate.
        const wait = this.#app.limits.waitFor(Number(this.id));
        const limit = wait === undefined ? "" : JSON.stringify(wait);

        if (this.#live === undefined || this.#live.from !== live || this.#live.limit !== limit) {
            const projected = projectLive(live);

            this.#live = {
                from: live,
                limit,
                projected:
                    wait === undefined ? projected : { ...projected, limit: projectLimit(wait) },
            };
        }

        return this.#live.projected;
    }

    /**
     * The live run for this client. One whose code takes protocol 3 gets the message as what changed since its last
     * update; older code, the whole message each time.
     */
    #liveFor(client: Client, state: LiveState | undefined, pane = false): ClientLiveUpdate {
        const original = this.#projectLive(state);
        let live = client.user.role === "owner" ? original : sharedLive(original);

        if (pane) {
            const blocks = live.generation?.message?.blocks.filter(
                (block) => block.type === "text",
            );

            live = {
                busy: live.busy,
                ...(blocks && live.generation
                    ? { generation: { attempt: live.generation.attempt, message: { blocks } } }
                    : {}),
            };
        }

        const generation = live.generation;
        const sent = client.liveBlocks;

        client.liveBlocks = generation?.message?.blocks;

        if (generation?.message === undefined || sent === undefined || (client.protocol ?? 1) < 3) {
            return live;
        }

        return {
            ...live,
            generation: {
                ...generation,
                message: liveMessageDelta(sent, generation.message.blocks),
            },
        };
    }

    /** The queue as its rows show it: each message's start, who sent it, and the subagents a message of reports is from. */
    #inbox(items: InboxItem[]) {
        const waiting = new Set<number>();
        const rows = items.map((item) => {
            const id = item.id as unknown as number;

            waiting.add(id);

            if (item.mode === "write") {
                const command = String(
                    (item.entry.data as { command?: unknown } | undefined)?.command ?? "",
                );

                // A `!` command, or an extension command's card written while Pi works.
                return {
                    id,
                    mode: item.mode,
                    ...(item.entry.kind === SHELL_ENTRY
                        ? { text: cutQueued(`$ ${command}`) }
                        : item.entry.kind === COMMAND_ENTRY
                          ? { text: cutQueued(`/${command}`) }
                          : {}),
                };
            }

            let queued = this.#queued.get(id);

            if (queued === undefined) {
                const text = queuedText(item.content);

                queued = { text: cutQueued(text), reports: reportNames(text) };
                this.#queued.set(id, queued);
            }

            const submitter = this.#app.attribution.submitterOf(id, this);
            const presented = queuePresentation(
                item.entry?.kind,
                queuedText(item.content),
                item.entry?.data,
                this.#app.webs.presentations(),
                submitter.by !== undefined,
            );

            return {
                id,
                mode: item.mode,
                ...submitter,
                ...(presented === undefined
                    ? {
                          text: queued.text,
                          // A person's message is not one of reports, whatever it starts with.
                          ...(submitter.by === undefined && queued.reports !== undefined
                              ? { reports: queued.reports }
                              : {}),
                      }
                    : {
                          label: presented.label,
                          ...(presented.summary === undefined
                              ? {}
                              : { summary: presented.summary }),
                      }),
            };
        });

        for (const id of this.#queued.keys()) {
            if (!waiting.has(id)) {
                this.#queued.delete(id);
            }
        }

        return rows;
    }

    /** Update the peek tiles soon: at most once every `PEEK_MS`, and only for tabs whose tile changed. */
    schedulePeek(): void {
        if (this.#peekTimer !== undefined || this.peekers.size === 0) {
            return;
        }

        this.#peekTimer = setTimeout(() => {
            this.#peekTimer = undefined;
            const summaries = new Map<boolean, { summary: PeekSummary; json: string }>();

            for (const client of this.peekers) {
                const owner = client.user.role === "owner";
                let tile = summaries.get(owner);

                if (!tile) {
                    const summary = this.peek(owner);

                    if (!summary) {
                        return;
                    }

                    tile = { summary, json: JSON.stringify(summary) };
                    summaries.set(owner, tile);
                }

                this.#sendPeek(client, tile.summary, tile.json);
            }
        }, PEEK_MS);
        this.#peekTimer.unref();
    }

    /** Send one peeker the tile now, as it starts showing it. */
    pushPeek(client: Client): void {
        const summary = this.peek(client.user.role === "owner");

        if (summary !== undefined) {
            this.#peekSent.delete(client);
            this.#sendPeek(client, summary, JSON.stringify(summary));
        }
    }

    #sendPeek(client: Client, summary: PeekSummary, json: string): void {
        if (this.#peekSent.get(client) === json) {
            return;
        }

        this.#peekSent.set(client, json);
        client.send("peek", summary);
    }

    /** This session as a peek tile shows it, from the newest few entries: cheap however long the session is. */
    peek(owner = false): PeekSummary | undefined {
        const view = this.#view;

        if (view === undefined) {
            return undefined;
        }

        const recent: ClientEntry[] = [];

        for (let index = view.entries.length - 1; index >= 0; index--) {
            const projected = this.#entry(view.entries[index]!);

            if (projected !== null) {
                recent.push(owner ? projected : sharedEntry(projected));

                if (recent.length === PEEK_ENTRIES) {
                    break;
                }
            }
        }

        const live = this.#projectLive(view.docs["pi.live"] as LiveState | undefined);
        const approvals = this.#app.approvals.all().filter((review) => !review.ownerOnly || owner);
        const waiting = new Set(
            approvals
                .filter((request) => request.conversationId !== this.id)
                .map((request) => request.conversationId),
        );

        return {
            conversationId: this.id,
            lines: peekLines(recent.reverse(), owner ? live : sharedLive(live)),
            // The subagents at work here, as the subagents bar lists them: the tile rows get what each does from
            // their own peeks, which the tab asks for while the rows are on its screen.
            agents: Object.entries(this.subagents)
                .filter(
                    ([, record]) =>
                        this.#app.isBusy(record.conversationId) ||
                        waiting.has(record.conversationId),
                )
                .sort(([, a], [, b]) => (b.askedAt ?? 0) - (a.askedAt ?? 0))
                .map(([name, record]) => ({
                    name,
                    conversationId: record.conversationId,
                    ...(record.asked === undefined ? {} : { asked: record.asked }),
                    ...(record.askedAt === undefined ? {} : { askedAt: record.askedAt }),
                })),
            // Its own calls waiting for someone; for a session, its subagents' too, as they make the session wait.
            approvals: approvals
                .filter(
                    (request) =>
                        request.conversationId === this.id ||
                        this.#app.rootOf(request.conversationId) === this.id,
                )
                .map((request) => ({
                    id: request.id,
                    conversationId: request.conversationId,
                    tool: request.tool,
                    subject: request.subject.slice(0, PEEK_SUBJECT),
                    reason: request.reason.slice(0, PEEK_REASON),
                    ...(request.requestedBy === undefined
                        ? {}
                        : { requestedBy: request.requestedBy }),
                    ...(request.form === undefined ? {} : { form: true as const }),
                    ...(request.customization === undefined
                        ? {}
                        : { customization: true as const }),
                })),
        };
    }

    /** Is this person here, in any tab? */
    has(userId: string): boolean {
        for (const client of this.clients) {
            if (client.user.id === userId) {
                return true;
            }
        }

        return false;
    }

    /** The people here, one row per person however many tabs they have open, and where each is typing. */
    presence(): { conversationId: ConversationId; people: Person[] } {
        const people = new Map<string, Person>();
        const visible = new Set<string>();

        for (const client of this.clients) {
            if (client.visible !== false) {
                visible.add(client.user.id);
            }

            const person = people.get(client.user.id);

            if (person !== undefined) {
                person.tabs++;
            } else {
                people.set(client.user.id, {
                    id: client.user.id,
                    name: client.user.name,
                    role: client.user.role,
                    tabs: 1,
                });
            }
        }

        for (const person of people.values()) {
            if (!visible.has(person.id)) {
                person.away = true;
            }
        }

        for (const [userId, state] of this.#typing) {
            const person = people.get(userId);

            if (person !== undefined) {
                person.typing = state.where;
            }
        }

        return { conversationId: this.id, people: [...people.values()] };
    }

    pushPresence(): void {
        const presence = this.presence();

        for (const client of this.clients) {
            client.send("presence", presence);
        }
    }

    /** Someone started, kept, or stopped typing. Only changes are sent; a renewal just extends the timer. */
    setTyping(userId: string, where: TypingPlace | null): void {
        const current = this.#typing.get(userId);

        clearTimeout(current?.timer);

        if (where === null) {
            if (current === undefined) {
                return;
            }

            this.#typing.delete(userId);
        } else {
            const timer = setTimeout(() => {
                this.#typing.delete(userId);
                this.pushPresence();
            }, TYPING_MS);

            timer.unref();
            this.#typing.set(userId, { where, timer });

            if (current?.where === where) {
                return;
            }
        }

        this.pushPresence();
    }

    keepOpen(): void {
        clearTimeout(this.#closeTimer);
        this.#closeTimer = undefined;
    }

    /** Close shortly after the last tab, tile or reader leaves, so a reload does not rebuild the view. */
    closeLater(onClose: () => void): void {
        clearTimeout(this.#closeTimer);
        this.#closeTimer = setTimeout(() => {
            if (this.clients.size === 0 && this.peekers.size === 0 && this.panes.size === 0) {
                this.close();
                onClose();
            }
        }, 30_000);
        // Waiting to close keeps nothing running: a server that stops (its tabs leaving as it goes) exits at once.
        this.#closeTimer.unref();
    }

    close(): void {
        clearTimeout(this.#timer);
        clearTimeout(this.#closeTimer);
        clearInterval(this.#headTimer);
        clearTimeout(this.#peekTimer);
        this.#peekTimer = undefined;

        for (const state of this.#typing.values()) {
            clearTimeout(state.timer);
        }

        this.#typing.clear();
        void this.#watch?.stop();
        this.#watch = undefined;
        this.#view = undefined;
        this.#projected.clear();
        this.#queued.clear();
    }
}
