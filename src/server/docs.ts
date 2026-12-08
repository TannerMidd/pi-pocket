/**
 * Pi Pocket's own durable documents. They live next to the transcripts in the same storage and change in the same
 * commits, so a crash never leaves them disagreeing with the conversation.
 *
 * Kinds are part of the stored data: rename one and old sessions lose it.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import {
    type CheckpointInfo,
    type ConversationId,
    defineDoc,
    defineDocFamily,
    type EntryId,
    type TaskId,
} from "@earendil-works/pi-durable";
import type { ManagedFolderProof } from "./managed-storage.ts";
import type { SurfacesState } from "./surfaces/types.ts";
import type { Repeat } from "./when.ts";
import type { Worktree } from "./worktrees.ts";

/**
 * Every document here keeps only its current value, so its stored history is one base and the deltas after it, and a
 * cold read replays them all: without a new base now and then, a busy one (spend, the sessions list) replays tens of
 * thousands. Writing a base drops the revisions before it. Not part of the stored semantics, so safe to change.
 */
const rebased = {
    checkpointWhen: (_value: unknown, _ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64,
};

/**
 * A change that deletes a whole item (`items.<id>`) is a base too: the storage drops the revisions before it, so what
 * was deleted (`artifacts.ts`) is not kept in them.
 */
const rebasedOnDelete = {
    checkpointWhen: (_value: unknown, ops: unknown, info: CheckpointInfo) =>
        info.deltasSinceBase >= 64 ||
        (ops as readonly (readonly [string, (readonly unknown[])?])[]).some(
            (op) => op[0] === "d" && (op[1]?.length ?? 0) <= 2,
        ),
};

/**
 * Immutable provenance stamp for sessions started through a peer link and all of their descendants
 * (forks, linked sessions, and subagents via root lookup). Never carries host paths, URLs, or tokens.
 */
export type PeerOrigin = {
    readonly linkId: string;
    readonly principalId: string;
};

/**
 * B-internal binding for a server-provisioned private offline Gondolin sandbox created under a
 * B-selected `sandboxOnly` peer link. Never exposed on the wire or selectable by peer A.
 */
export type PeerSandboxBinding = {
    readonly kind: "gondolin";
    readonly sandboxId: string;
    readonly linkId: string;
    readonly operationKey: string;
    readonly networkMode: "off";
};

export type SessionMeta = {
    title?: string;
    cwd: string;
    createdAt: number;
    updatedAt: number;
    createdBy?: string;
    archived?: boolean;
    /** Immutable peer provenance stamp; absent for ordinary local sessions. */
    peerOrigin?: PeerOrigin;
    /** B-internal exact own-link sandbox binding for a sandbox-only peer session. */
    peerSandbox?: PeerSandboxBinding;
    /** The session this one was forked from, and the last entry it inherited; no entry: forked before the first message. */
    forkedFrom?: { id: number; entryId?: number };
    /** Exact uploads on the inherited inputs or the input this fork was created to resend. */
    inheritedUploads?: string[];
    /** A retained filename alone is not authority to read mutable bytes. */
    inheritedUploadContent?: Record<string, { size: number; sha256: string }>;
    /** The session that started this one (`linked-sessions.ts`): a link only, which gives no access and owns nothing. */
    linkedFrom?: { id: number };
    /**
     * False: this session, as a lead, takes no run-end answers from the sessions it started (`linked-sessions.ts`,
     * `reports`), and a message from it asks the target to send its answer. Absent: it takes them.
     */
    linkedReports?: false;
    /** The most Pi may spend here, in dollars, subagents included. */
    budget?: number;
    /** The git worktree the session works in, when it has one of its own. */
    worktree?: Worktree;
    /**
     * Where the session says it is (`team step`, since 0.33.0): one line, when it said so, and when it expects to be done
     * with that step.
     */
    step?: { text: string; at: number; eta?: number };
    /** The session of Pi's in the terminal this one continues, and how many messages its file had then. */
    fromPi?: { session: string; count: number };
    /**
     * The id of the person whose PiP this is: their assistant, which looks after their other sessions (`pip.ts`). PiP is
     * kept out of the session list; an older Pi Pocket, which does not know this field, lists it as a session.
     */
    pip?: string;
};

/**
 * Its catalogue entry went in the same commit that wrote this. `conversations`: what a later purge takes. `done`: when
 * Pocket's own files went; until then, each start goes on with them.
 */
export type RemovedSession = {
    title?: string;
    cwd: string;
    conversations: number[];
    by: string;
    at: number;
    worktree?: Worktree;
    /** The session it was forked from: a fork of this one still reads that session's uploads through it. */
    forkedFrom?: { id: number; entryId?: number };
    /** Directory scopes captured in the removal commit. Older records authorize no file deletion. */
    folders?: {
        uploads: Record<string, ManagedFolderProof>;
        background: Record<string, ManagedFolderProof>;
        worktree?: ManagedFolderProof;
    };
    /** Upload folders still retained or awaiting owner review. */
    keepUploads?: number[];
    done?: number;
    /** When the session's rows were purged from `pocket.sqlite`. Absent while a live fork still reads it. */
    purged?: number;
    left?: string[];
};

/** Stored data: never rename the kind. */
export const DeletedDoc = defineDoc<{ items: Record<string, RemovedSession> }>({
    kind: "pocket.deleted",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** The catalogue of user-facing sessions: ownerless conversations created by the app. Subagents are not listed. */
export const SessionsDoc = defineDoc<{ items: Record<string, SessionMeta> }>({
    kind: "pocket.sessions",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** The server records each completed upload before it returns the descriptor. Forks issue their own uploads. */
export const IssuedUploadsDoc = defineDoc<{
    files: Record<string, { name: string; mime: string; size: number; sha256: string }>;
}>({
    kind: "pocket.issued-uploads",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ files: {} }),
});

/** Interrupt handoffs not yet admitted as messages: retries find the same durable task, even after a restart. */
export const InterruptsDoc = defineDoc<{ pending: Record<string, number> }>({
    kind: "pocket.interrupts",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ pending: {} }),
});

/** A paused queued message: it goes to Pi only when someone sends it. */
export type HeldMessage = {
    /** Stable key for editing or dropping this held message. */
    key: string;
    /** Pi Durable's `UserInput`, as it was queued. */
    content: JsonValue;
    mode: "steer" | "followUp";
    /** The request id it goes out with: its sender's, so it stays theirs, and a retry never sends it twice. */
    requestId: string;
    /** Pi Durable's `InputEntry`, when it had one. */
    entry?: JsonValue;
    /** Who wrote it, when a person did. */
    by?: string;
    heldAt: number;
};

/** Messages kept from the queue by a Stop or an Interrupt, in their order. */
export const HeldDoc = defineDoc<{ items: HeldMessage[] }>({
    kind: "pocket.held",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: [] }),
});

/** Favorite working folders in shortcut order, private to each person and shared by their devices. */
export const FolderFavoritesDoc = defineDoc<{ users: Record<string, string[]> }>({
    kind: "pocket.folder-favorites",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ users: {} }),
});

/**
 * The addresses this session knows its linked sessions by, so no session id goes into its transcript. A fork starts with
 * none, so it leaves the team: the addresses in the history it inherited do not resolve there.
 */
export const LinkedSessionPeersDoc = defineDoc<{ peers: Record<string, number> }>({
    kind: "pocket.linked-session-peers",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ peers: {} }),
});

/**
 * Messages between the linked sessions of one team since a person last wrote in any of them, kept on the team's top
 * session. Before 0.19.0 sessions stopped past 20 until a person wrote; since 0.28.0 nothing counts them, and this is
 * no longer written. Kept so the copies older versions stored keep their definition.
 */
export const LinkedSessionRelayDoc = defineDoc<{ sent: number }>({
    kind: "pocket.linked-session-relay",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ sent: 0 }),
});

/**
 * What each call to start or message a linked session did, by its key hashed with the session: the session it made or
 * messaged, whom Pi worked for, and when. A call run again finds it, so it acts once. `linked-sessions.ts` keeps them
 * 30 days, and the newest 1000, as `shell.ts` keeps its requests. (Not a document family: those cannot be pruned.)
 */
export const LinkedSessionCallsDoc = defineDoc<{
    items: Record<
        string,
        {
            conversationId?: number;
            by?: string;
            at: number;
            /**
             * For an interrupting send, the run key snapshotted before aborting (`null` when idle), so a replay after
             * a crash never cancels newer work or the replacement order itself.
             */
            interruptRun?: string | null;
            /**
             * What a stop, an archive, a reports switch, or an extension's compaction (`extension-compaction.ts`)
             * returned, so a repeat gives that and changes nothing again. `stopping`: the stop has not finished. A
             * reports switch names its own session in `conversationId`.
             */
            result?:
                | {
                      busy: boolean;
                      stopping?: boolean;
                      withdrawn?: number;
                      jobs?: { id: string; command: string }[];
                  }
                | { archived: boolean; repeating: number }
                | { take: boolean }
                | { sent: { busy: boolean; queued: number } }
                | { compaction: { status: "started" | "running"; taskId: number } };
        }
    >;
}>({
    kind: "pocket.linked-session-calls",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * Who wrote each user message, by entry id. `requesters` holds, for a message no person wrote (a parent's message to
 * its subagent), whose work it is: the person the parent worked for then. `requests` is unused.
 */
export const AuthorsDoc = defineDoc<{
    requests: Record<string, string>;
    entries: Record<string, string>;
    requesters?: Record<string, string>;
}>({
    kind: "pocket.authors",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ requests: {}, entries: {} }),
});

export type ArtifactType = "html" | "markdown" | "svg";

export type ArtifactAsset = { hash: string; size: number; type: string };

export type ArtifactVersion = {
    version: number;
    /** The tool task that wrote it; a replayed call finds its version instead of writing another. */
    taskId: TaskId;
    /**
     * The call within that task. One codemode task makes many calls; versions from before this field match on the task
     * alone.
     */
    callId?: string;
    size: number;
    createdAt: number;
    /**
     * Made by `artifact_inline`: a card in a reply shows this version, so its artifact stays HTML (`type` is per
     * artifact, and would change every version's page).
     */
    inline?: true;
    /** Bundle paths map to immutable, content-addressed bytes. */
    assets?: Record<string, ArtifactAsset>;
};

export type ArtifactMeta = {
    title: string;
    type: ArtifactType;
    group?: string;
    kind?: "page" | "deck";
    versions: ArtifactVersion[];
};

/** Newest version last. `ended`: each deleted artifact's last version number, so that a number is never reused. */
export const ArtifactsDoc = defineDoc<{
    items: Record<string, ArtifactMeta>;
    ended?: Record<string, number>;
}>({
    kind: "pocket.artifacts",
    version: 1,
    ...rebasedOnDelete,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ items: {} }),
});

/** One artifact version's content, keyed `<artifactId>@<version>`. */
export const ArtifactBodyDoc = defineDocFamily<{ content: string }, { content: string }>({
    kind: "pocket.artifact-body",
    version: 1,
    ...rebased,
    family: true,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: (seed) => ({ content: seed.content }),
});

/** Immutable asset bytes, shared across conversations and keyed by their SHA-256 hash. */
export const ArtifactAssetDoc = defineDocFamily<{ base64: string }, { base64: string }>({
    kind: "pocket.artifact-asset",
    version: 1,
    ...rebased,
    family: true,
    scope: "session",
    initial: (seed) => ({ base64: seed.base64 }),
});

/** What one person saved for one artifact (`artifact-state.ts`): a JSON value, the page's schema label, and when. */
export type ArtifactStateValue = { value: JsonValue; schema?: string; at: number };

/**
 * What artifact pages save for the people who use them, by artifact id, then person id: a filter, a form's inputs. It is
 * not in the model's context, and a fork starts with none: each person's state stays in the session it was saved in.
 */
export const ArtifactStateDoc = defineDoc<{
    items: Record<string, Record<string, ArtifactStateValue>>;
}>({
    kind: "pocket.artifact-state",
    version: 1,
    ...rebasedOnDelete,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * One artifact version published to anyone with its address (`share.ts`), under a token that is the whole of the access:
 * no sign-in. `version` is the version it shows, or absent to follow the artifact's newest.
 */
export type ArtifactShare = {
    /** The conversation the artifact is in. */
    conversation: string;
    id: string;
    version?: number;
    /** Who published it, and when. */
    by: string;
    createdAt: number;
    /** When it closes; absent: never. */
    expiresAt?: number;
};

/**
 * Asset hashes that deleted artifacts used, each with the number of when it came: `artifacts.ts` retires an asset's bytes
 * once no artifact in any conversation names it, and a new version that stores the hash takes it out of here.
 */
export const ArtifactSweepDoc = defineDoc<{ seq: number; hashes: Record<string, number> }>({
    kind: "pocket.artifact-sweep",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ seq: 0, hashes: {} }),
});

/** The artifact shares of the whole app, by their token. */
export const ArtifactSharesDoc = defineDoc<{ items: Record<string, ArtifactShare> }>({
    kind: "pocket.artifact-shares",
    version: 1,
    ...rebasedOnDelete,
    scope: "session",
    initial: () => ({ items: {} }),
});

/**
 * A page that an extension module shows to anyone with its address (`/l/<token>`, `public-links.ts`), under a token
 * that is the whole of the access: no sign-in. The module's own page handler draws it.
 */
export type PublicLink = {
    /** The module that made it, and whose page handler answers it. */
    module: string;
    createdAt: number;
    /** When it closes. A link always closes: at most `MAX_LINK_HOURS` after it was made. */
    expiresAt: number;
    /** How many answered posts it takes still; absent: any number until it closes. 0: it has closed. */
    uses?: number;
    /** When its last use was claimed: kept a while after, so a page that refuses the post can give the use back. */
    usedAt?: number;
    /** Who it was made for (a person's id), and the session it is about, when the module says. */
    by?: string;
    conversation?: number;
    /** The module's own small JSON value. */
    data?: JsonValue;
};

/** The public links of the whole app, by their token. */
export const PublicLinksDoc = defineDoc<{ items: Record<string, PublicLink> }>({
    kind: "pocket.public-links",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

export type SubagentRecord = {
    conversationId: ConversationId;
    /** Answers already reported to the parent: several messages can end in one answer, reported once. */
    reported: EntryId[];
    /** What the parent asked it last, the start of it, and when. */
    asked?: string;
    askedAt?: number;
    /**
     * When it last answered, or failed to (`failed`), what the parent asked, or, once it failed, a person's own message to
     * it; and why it failed, or that it was stopped.
     */
    answeredAt?: number;
    failed?: boolean;
    error?: string;
    /**
     * The failure a person dealt with (seen, or dismissed), by its `answeredAt`: it needs nobody now. A later failure has
     * a later time, so it needs them again.
     */
    dealtAt?: number;
    /**
     * When a person hid it from its parent's subagents bar: the time of the newest thing it had done then (its `askedAt`
     * or `answeredAt`). It shows again once it does something newer, or someone opens it.
     */
    hiddenAt?: number;
    /** The stall watch's marks for its current quiet spell (`extensions/subagents.ts`): since when, and what it did. */
    stall?: { since: number; told?: true; stopped?: true; classified?: true };
    /** How often the stall watch stopped its work since it last answered: 2 at most, then a person decides. */
    stops?: number;
    /** Who stopped its run: a person, its parent (`subagent stop`), or the stall watch. A new message clears it. */
    stoppedBy?: "person" | "parent" | "deadline";
};

/** A subagent's report waiting to go to its parent: all those waiting go together, as one message. */
export type PendingReport = { name: string; text: string; requestedBy?: string };

/** Values codemode scripts keep with `store(key, value)`, read back with `load(key)` in later scripts. */
export const CodemodeStoreDoc = defineDoc<{ values: Record<string, JsonValue> }>({
    kind: "pocket.codemode-store",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ values: {} }),
});

/** A conversation's named background subagents, and the reporter task of each message sent to them. */
export const SubagentsDoc = defineDoc<{
    agents: Record<string, SubagentRecord>;
    reporters: Record<string, TaskId>;
    /** Reports not yet sent to the parent. */
    outbox?: PendingReport[];
    /** The task sending them, while there is one. */
    courier?: TaskId;
    /** The task that looks for subagents at work that make no progress, while any is at work. */
    stallWatch?: TaskId;
    /**
     * The batch taken from the outbox, kept until it has left the parent's queue, with the request id it goes with: a
     * courier that stops before then leaves it to the next, which sends it again under that id, so it goes once.
     */
    sending?: {
        request: string;
        reports: PendingReport[];
        /** A person took it out of the parent's queue (the queue's ×, or Stop): it is gone, not sent again. */
        discarded?: true;
    };
    /** How many batches went so far, for their request ids. */
    batches?: number;
    /**
     * Why the reports wait, while a spend limit holds them back: the parent would start a turn for them that its
     * session, or whoever pays there, may not pay for. They go when the limit is raised.
     */
    held?: string;
    /** An earlier build's names of the batch in the queue: no longer written, and cleared where found. */
    delivering?: string[];
}>({
    kind: "pocket.subagents",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    // A fork starts without subagents: they belong to the conversation that spawned them.
    fork: "initial",
    initial: () => ({ agents: {}, reporters: {} }),
});

export type ChatMessage = {
    /** Made from the client's request id, so a retried send does not post twice. */
    id: string;
    userId: string;
    /** The sender's name when sent, for people removed since. */
    name: string;
    text: string;
    at: number;
    /** "event": a line of activity ("Alex stopped the run"), not something someone wrote. */
    kind?: "event";
    /** People named with `@Name` in the text. */
    mentions?: string[];
    /** A transcript message this one discusses. */
    quote?: { entryId: number; text: string };
};

/** The people's side chat in one conversation, oldest first, with activity lines. Pi does not see it. */
export const ChatDoc = defineDoc<{ messages: ChatMessage[] }>({
    kind: "pocket.chat",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ messages: [] }),
});

/** Messages a chat keeps; older ones drop off. */
export const CHAT_LIMIT = 500;

/** Emoji reactions to transcript entries: entry id → emoji → user ids. */
export const ReactionsDoc = defineDoc<{ entries: Record<string, Record<string, string[]>> }>({
    kind: "pocket.reactions",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ entries: {} }),
});

export type Pin = {
    /** `e<entryId>` or `c<chatId>`: pinning the same thing again unpins it. */
    id: string;
    entryId?: number;
    chatId?: string;
    /** A snippet of what was pinned, taken when pinned. */
    text: string;
    /** Who wrote the pinned message: a person's name or "Pi". */
    author: string;
    by: string;
    at: number;
};

/** Pinned messages of one conversation, newest last. */
export const PinsDoc = defineDoc<{ items: Pin[] }>({
    kind: "pocket.pins",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ items: [] }),
});

export type Notes = { text: string; rev: number; by?: string; at?: number };

/** One shared notes page per conversation. `rev` rises with every save, so two editors cannot overwrite each other unseen. */
export const NotesDoc = defineDoc<Notes>({
    kind: "pocket.notes",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ text: "", rev: 0 }),
});

export type Turns = { on: boolean; driver?: string; asks: string[] };

/** Take turns: while on, only the driver sends to Pi or changes its settings. */
export const TurnsDoc = defineDoc<Turns>({
    kind: "pocket.turns",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ on: false, asks: [] }),
});

/** `ask`: an extension's question (`host.ask`), answered or declined rather than allowed or denied. Since 0.22.0. */
export type Decision = { allow: boolean; by: string; userId: string; at: number; ask?: true };

/**
 * Durable pre-consume intent for an in-flight remote peer approval decision.
 * NOT an effective grant on replay, restart, replacement, or revocation: binds the exact
 * challenge, origin, session, task, call, and peer principal before releasing the live guard,
 * and is cleared once settled. Never carries command text, guard reason, or secrets.
 */
export type PeerApprovalIntent = {
    readonly challenge: string;
    readonly linkId: string;
    readonly peerId: string;
    readonly principalId: string;
    readonly by: string;
    readonly sessionId: number;
    readonly approvalId: string;
    readonly taskId: number;
    readonly callId: string;
    readonly tool: string;
    readonly allow: boolean;
    readonly payloadHash: string;
    readonly at: number;
};

/** Who allowed or denied each tool call Lancet Guard asked about, by tool call id. */
export const DecisionsDoc = defineDoc<{
    calls: Record<string, Decision>;
    peerIntents?: Record<string, PeerApprovalIntent>;
}>({
    kind: "pocket.decisions",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ calls: {} }),
});

/** The text a subagent report starts with; the UI renders these as report cards. */
export const REPORT_PREFIX = "[subagent ";

/** Why a subagent that was stopped did not answer, in its report and its record. */
export const STOPPED = "stopped before it answered";

/** Plan mode: while on, Pi reads and proposes, and anything that would change something is blocked. */
export const PlanDoc = defineDoc<{ on: boolean; by?: string; at?: number }>({
    kind: "pocket.plan",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ on: false }),
});

export type Schedule = {
    /** Short and stable: what people and Pi use to cancel it. */
    id: string;
    /** What was asked for, as shown in the list. */
    text: string;
    /** What Pi gets: the text marked as scheduled, with who set it when several people use this server. */
    content: string;
    /** When it goes out next. */
    next: number;
    every?: Repeat;
    /** The time zone its clock times are in. */
    zone: string;
    /** Who set it; absent when Pi did. */
    by?: string;
    /** For one Pi set up: whom Pi worked for then. It goes out as Pi's, but as their work. */
    requestedBy?: string;
    createdAt: number;
    /** How many times it went out: each time sends with its own request id, so a restart never sends one twice. */
    runs: number;
    /** How many of a repeat's times sent nothing because its last message still waited in the queue (`schedules.ts`). */
    skipped?: number;
    /** When the newest of those was. */
    skippedAt?: number;
    /** The durable task that sends it. */
    taskId: TaskId;
    /** Set by the same call already, when a tool call is replayed: its `taskId:callId`. */
    key?: string;
    /** How many times it was edited: what an editor's save checks, so a save from an older copy is refused. */
    revision?: number;
    /** Paused by a person: it sends nothing until someone resumes it. When, and by whom. */
    paused?: { at: number; by: string };
    /** Summarize everything before the message it sent last, before each sending (`schedules.ts`). */
    compactBefore?: true;
    /** While this schedule compacts: another schedule of the session does not compact meanwhile. */
    compacting?: true;
};

/** Messages that go to Pi later, or on repeat. A fork starts without them: they belong to who set them up. */
export const ScheduleDoc = defineDoc<{ items: Record<string, Schedule>; delivered?: true }>({
    kind: "pocket.schedules",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/** A command Pi started in the background (`background.ts`), and how it ended. */
export type BackgroundTask = {
    /** Short and stable: identifies this attempt, including its processes and output. */
    id: string;
    /** A legacy row is a standalone job, never grouped by command or process. */
    jobId?: string;
    attempt?: number;
    resumedFrom?: string;
    superseded?: true;
    processObservedAt?: number;
    processAlive?: boolean;
    lastOutputAt?: number;
    outputBytes?: number;
    /** On a running attempt, the watch committed its quiet stop and must finish it after restart. */
    timedOut?: true;
    launchFailed?: true;
    /** The launcher ended this attempt before it called the process adapter. No process can belong to it. */
    neverSpawned?: true;
    command: string;
    cwd: string;
    /** Its process, the leader of its own process group; 0 while it is starting. */
    pid: number;
    /** When its process started, in the kernel's clock ticks since boot: with `pid`, what says it is still the same. */
    startTicks?: number;
    startedAt: number;
    /** `starting` from when it is reserved until its process is known; `running` while any process of its group runs. */
    status: "starting" | "running" | "exited" | "stopped" | "lost";
    /** Its exit code, once it exited by itself. */
    code?: number;
    /** `split`'s exit code, when writing its log failed (a full disk): its output may stop short. */
    logFailed?: number;
    /** Why Pi Pocket stopped it, when it did of itself (its output came too fast to keep, or nothing for too long). */
    why?: string;
    /** "person": a person stopped it, and Pi is told, as Pi may wait for it. */
    by?: "person";
    /** How long it may print nothing before Pi Pocket stops it; 0 or absent (a task from before 0.29): no limit. */
    quietMs?: number;
    /** Processes it started that left its group and still ran when it ended (a daemon): a stop ends them. */
    left?: number[];
    /** The machine's boot it started in: a task of another boot has no process left. */
    boot?: string;
    endedAt?: number;
    /** When Pi was told that it ended, if it was: a task told once is not told again. */
    toldAt?: number;
    /**
     * Pi is still to be told that it ended. Set when it ends, so a task that ended before 0.28 (told then, with no
     * `toldAt`) is not told again.
     */
    untold?: true;
    /** The request id of the message that tells it, saved before that message is sent, until it is told. */
    batch?: string;
    /** Whether Pi gets a message when it ends: false for one Pi stopped itself, which needs no message. */
    notify: boolean;
    /** Whom Pi worked for when it started the command: its message goes out as their work. */
    requestedBy?: string;
    /** The durable task that watches it. */
    taskId: TaskId;
    /** Set by the same call already, when a tool call is replayed: its `taskId:callId`. */
    key?: string;
    /** The size of its log's segments, in bytes: a segment's place in the output follows from its number. */
    segment?: number;
    /** How much of its output Pi has read, in bytes from its very start (counting what a sweep removed). */
    read: number;
};

export type BackgroundJobSummary = {
    jobId: string;
    attemptId: string;
    attempt: number;
    resumedFrom?: string;
    startedAt: number;
    endedAt?: number;
    status: BackgroundTask["status"];
    outcome?: "exited" | "timeout" | "failure" | "stopped" | "lost";
    processObservedAt?: number;
    processAlive?: boolean;
    lastOutputAt?: number;
    outputBytes?: number;
    code?: number;
};

export type BackgroundState = {
    items: Record<string, BackgroundTask>;
    /** Monotonic attempt IDs cannot alias a pruned attempt's processes or its watch. */
    nextAttemptId?: number;
    /** Adverse attempts have their own retention, independent of later successful launcher exits. */
    adverse?: BackgroundJobSummary[];
};

/** Commands Pi runs in the background. A fork starts without them: their processes belong to the session they were started in. */
export const BackgroundDoc = defineDoc<BackgroundState>({
    kind: "pocket.background",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {}, nextAttemptId: 1 }),
});

/** One compact receipt per keyed start. Trimming task rows or logs never permits a second launch. */
export const BackgroundCallDoc = defineDocFamily<{ attemptId: string; requestedBy?: string }, null>(
    {
        kind: "pocket.background-call",
        version: 1,
        ...rebased,
        family: true,
        scope: "conversation",
        history: "latest",
        fork: "initial",
        initial: () => ({ attemptId: "" }),
    },
);

/** The last check of a goal: whether it passed, its exit code, and the end of its output. */
export type GoalCheck = { passed: boolean; code: number; at: number; tail: string };

/**
 * "Done when": Pi keeps working until a check command passes, up to `max` checks. `counted` holds the generation
 * tasks whose answer was checked already, so an answer replayed after a restart is not counted twice.
 */
export type Goal = {
    command: string;
    by: string;
    max: number;
    tries: number;
    status: "working" | "met" | "gave-up";
    last?: GoalCheck;
    counted: string[];
};

export const GoalDoc = defineDoc<{ goal?: Goal }>({
    kind: "pocket.goal",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/**
 * What Pi spent for each person, in dollars: the work goes to whoever asked for it. `counted` is how much of each
 * conversation's spend is in `people` already, so every dollar is counted once, also across restarts.
 */
export const SpendDoc = defineDoc<{
    people: Record<string, number>;
    counted: Record<string, number>;
    /**
     * Exact durable per-peer-link, per-root-session cumulative peer-paid USD (`linkId -> rootSessionId -> usd`),
     * updated atomically with `counted` and `people` for `peer:<linkId>` work in own `peerOrigin` sessions.
     */
    peerSessions?: Record<string, Record<string, number>>;
}>({
    kind: "pocket.spend",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ people: {}, counted: {} }),
});

export type Lesson = {
    /** Short and stable: what Pi and people use to change or remove it. */
    id: string;
    text: string;
    /**
     * The project it is for (`memory.ts`: the repository's shared git folder, or the folder); absent: everywhere.
     * `pocket-session:<root id>` (`sessionKey`): that session's own lessons, a key no folder has.
     */
    project?: string;
    /** The project's folder name, or the session's title, for people to read. */
    projectName?: string;
    /** The session it came from: a subagent's lesson is its session's. */
    from?: { conversationId: number; title: string };
    /** Who saved it, or whom Pi worked for when it did. */
    by: string;
    byPi: boolean;
    createdAt: number;
    updatedAt?: number;
    /** Saved by Pi, or by someone who is not the owner: unused until the owner approves it. */
    pending?: boolean;
    /**
     * A change to it in force that waits for the owner, as Pi or a guest proposed it: new text, or forgetting it. The
     * lesson stays as it is until then.
     */
    proposal?: { text?: string; forget?: boolean; by: string; byPi: boolean; at: number };
    /** The tool call that made it, `taskId:callId`: the call run again finds it instead of saving another. */
    key?: string;
};

/**
 * Memory: short lessons Pi keeps across sessions, by id, for one project, everywhere, or one session. Pi gets those
 * that apply in its system prompt (`extensions/memory.ts`).
 */
export const MemoryDoc = defineDoc<{ items: Record<string, Lesson> }>({
    kind: "pocket.memory",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/**
 * The page a conversation's browser last showed, and its size, to open it again after a restart. The page itself lives
 * in memory only (`browser.ts`).
 */
export const BrowserDoc = defineDoc<{
    url?: string;
    viewport?: { width: number; height: number; scale: number; mobile: boolean };
}>({
    kind: "pocket.browser",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({}),
});

/**
 * The extensions' commands one person ran here, keyed by the person's id: each request id with its task, oldest first.
 * A request sent again, also after a restart, finds its task. A fork starts without them.
 */
export const CommandRequestsDoc = defineDocFamily<{ items: Record<string, number> }, null>({
    kind: "pocket.extension-command-request",
    version: 1,
    ...rebased,
    family: true,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * The `!` commands people started here, by request id (`user:request`), oldest first: a request sent again after its
 * reply was lost runs its command once, also across a restart. A fork starts without them.
 */
export const ShellRequestsDoc = defineDoc<{ items: Record<string, number> }>({
    kind: "pocket.shell-requests",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * Why a session's run was stopped, when Pi Pocket stopped it for a known cause: a person's Stop, its lead, a spend
 * limit, an Interrupt, lost access, or the stall watch. Recorded before the stop.
 */
export type RunStop = {
    by: "person" | "lead" | "spend" | "interrupt" | "access" | "deadline";
    /** The person who stopped or interrupted it, whom its lead worked for, or who lost access. */
    who?: string;
    /** The lead's reason, the limit, or how long it made no progress. */
    note?: string;
    at: number;
};

/**
 * Why a session's last run failed, in the same short line the session list shows, or why it was stopped (`stop`,
 * since 0.33.0). A later run clears both when that run starts, so a process that starts again still knows a run that
 * gave up or was stopped. A stop is not a failure. `suppressed` keeps recent input entry ids of lead-stopped runs
 * whose stop report was suppressed by design so startup recovery does not re-report them after later runs.
 */
export const RunFailureDoc = defineDoc<{ text?: string; stop?: RunStop; suppressed?: number[] }>({
    kind: "pocket.run-failure",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/**
 * PiP's follows (`pip.ts`), by the key of the tool call that made each, so a call run again finds the follow it made.
 * `doneAt` marks one that reported (or was stopped); it stays a day, then goes.
 */
export const FollowsDoc = defineDoc<{
    items: Record<string, { taskId: number; session: number; at: number; doneAt?: number }>;
}>({
    kind: "pocket.pip-follows",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/**
 * Which provider pays, as PiP was last told to ask its person (`pip.ts`): the models their words named, at more than one
 * provider, and the newest entry of PiP's conversation then (`at`). Their next message answers it when it is just one of
 * those providers' whole name or id, in the same context.
 */
export const PipAskedDoc = defineDoc<{
    asked?: { models: { provider: string; id: string }[]; at: number };
}>({
    kind: "pocket.pip-asked",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/**
 * PiP's compactions whose summary PiP wrote itself (`pip-compact.ts`), by task id: their cost is in `pi.usage`, added
 * once. The newest few are kept.
 */
export const PipCompactionDoc = defineDoc<{ counted: number[] }>({
    kind: "pocket.pip-compaction",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ counted: [] }),
});

/** Whether a PR watch still looks (`watching`), or why it stopped. */
export type WatchStatus = "watching" | "merged" | "closed" | "gave-up" | "failed" | "expired";

/** A session's watch of its pull request (`watches.ts`). */
export type PrWatch = {
    /** `owner/name`, or `host/owner/name` for GitHub Enterprise. */
    repo: string;
    number: number;
    url: string;
    title: string;
    branch: string;
    /** The PR is in another repository than the session's folder: Pi is told to work in a checkout of it. */
    elsewhere?: boolean;
    /**
     * `gh`'s account could not push to the PR's repository when the watch began, so GitHub does not tell it who can
     * write there: members' and collaborators' remarks do not count, only the owner's (and bots' reviews).
     */
    unchecked?: boolean;
    /** Whose work it is: messages go to Pi for them, and their checks and spend limit apply. */
    by: string;
    /** Pi set it up, for `by`. */
    byPi?: boolean;
    createdAt: number;
    /** The durable task that looks. */
    taskId: TaskId;
    status: WatchStatus;
    /** When it looks next. */
    next: number;
    /** Messages sent to Pi, and the most it sends. */
    sent: number;
    max: number;
    /** Comments older than this were there before the watch: ISO time, as GitHub gives it. */
    since: string;
    /** Comments, reviews, and review comments told already, by id. */
    seen: string[];
    /** The commit whose failed checks Pi was told about, and the one whose conflicts. */
    failedSha?: string;
    conflictSha?: string;
    /** What the last look found, for the bar: the checks of the PR's last commit. */
    checks?: "pending" | "passed" | "failed" | "none";
    lastAt?: number;
    /** When it last found something to tell: two weeks with nothing and it stops. */
    lastNewsAt: number;
    /** Looks or sends in a row that failed, and why the last did: it stops after a while of them. */
    errors: number;
    note?: string;
    /** The tool call that set it up, so a replayed call finds it. */
    key?: string;
};

/** A session's PR watch. A fork starts without it: the PR is the session's. */
export const WatchDoc = defineDoc<{ watch?: PrWatch }>({
    kind: "pocket.pr-watch",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/** A webhook (`hooks.ts`): an address that turns each post to it into a message to a session's Pi, or to PiP. */
export type Hook = {
    /** In its address, with the secret. */
    id: string;
    secret: string;
    name: string;
    /** What Pi should do with each post: the message's first part. */
    instructions: string;
    /** User id of who authored the current `instructions` (distinct from creator `by` after an edit). */
    instructionsBy?: string;
    /** The session (or PiP) it messages. */
    target: number;
    /**
     * For GitHub: a post gets in only with GitHub's signature made with the secret, which is not in the address, so
     * whoever sees the address (a repository's admins do) cannot post as the hook. Absent: the secret is in the address.
     */
    signed?: boolean;
    /**
     * For GitHub: posts about what people outside the repository wrote (not its owner, nor members or collaborators who
     * can write to it) reach Pi too. Absent: they are dropped. Only a person sets it, in the hooks sheet.
     */
    anyone?: boolean;
    /** Who made it: posts go as their work, with their checks and spend limit. */
    by: string;
    createdAt: number;
    /** Posts that became messages, and when the last did. */
    count: number;
    lastAt?: number;
};

/** Every webhook, by id. */
export const HooksDoc = defineDoc<{ items: Record<string, Hook> }>({
    kind: "pocket.hooks",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** What a repository watch looks for (`repo-watches.ts`). */
export type RepoEvent = "issues" | "pulls" | "ci" | "releases" | "mentions";

/**
 * A watch of a GitHub repository `gh`'s account can push to: what happens there (new issues and PRs, CI failing on a
 * branch, releases, @pi mentions) goes, with its person's standing instructions, to PiP or a session.
 */
export type RepoWatch = {
    /** Short and stable: what PiP and people use to remove it. */
    id: string;
    /** `owner/name`, or `host/owner/name` off github.com, as GitHub spells it. */
    repo: string;
    events: RepoEvent[];
    /** What to do when something comes: the message's first part. */
    instructions: string;
    /** Issues and PRs with this label only. */
    label?: string;
    /** Issues and PRs assigned to `gh`'s account only. */
    assigned?: boolean;
    /** The branch whose failing CI counts; the repository's default branch. */
    branch: string;
    /**
     * Issues and PRs from anyone, not only from the repository's owner, and members and collaborators who can write to
     * it (and bots' PRs).
     * Only a person turns it on, in the hooks sheet; PiP cannot.
     */
    anyone?: boolean;
    /** The conversation it messages: its person's PiP, or a session. */
    target: number;
    /** Whose work it is: messages go for them, with their checks and spend limit. */
    by: string;
    /** PiP set it up, for `by`. */
    byPi: boolean;
    createdAt: number;
    /** What happened before this (ISO, as GitHub writes times) was there before the watch. */
    since: string;
    taskId: TaskId;
    /** When it looks next. */
    next: number;
    /** What was told already, by kind and id (`i12`, `p7`, `r123`, `v9`, `c456`, `l789`). */
    seen: string[];
    /** Messages sent, and when the last one went. */
    count: number;
    lastNewsAt?: number;
    /** When it last looked, and how many looks in a row failed, with why the last did. */
    lastAt?: number;
    errors: number;
    note?: string;
    /** The tool call that set it up, so a replayed call finds it. */
    key?: string;
};

/** Every repository watch, by id. */
export const RepoWatchesDoc = defineDoc<{ items: Record<string, RepoWatch> }>({
    kind: "pocket.repo-watches",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** One comment on a design, pinned to an element of one version (`extensions/design.ts`). */
export type DesignComment = {
    id: string;
    /** The artifact version it was made on. */
    version: number;
    /** The element it points at, as the page's inspector described it: shape-checked and cut to size by the server. */
    target: JsonValue;
    text: string;
    /** Who wrote it, by id and by name when they did (the name is kept if the person is removed). */
    by: string;
    byName: string;
    at: number;
    /** Set when someone marked it done. */
    resolved?: { by: string; at: number };
};

/** What a conversation keeps for one design artifact. */
export type DesignItem = {
    comments: DesignComment[];
    /** Each person's tweak values for it, by person id: the knobs of the page's manifest and what was set. */
    tweaks?: Record<string, { values: Record<string, string | number | boolean>; at: number }>;
    /** Versions that "Go back to this one" made, by version: the version whose content they copy. */
    restores?: Record<string, number>;
    accepted?: Record<
        string,
        { by: string; byName: string; at: number; rule: string; message: string }
    >;
};

/**
 * The Design workspace's own data (`extensions/design.ts`), by artifact id: shared comments, each person's tweaks, and
 * which versions were restored from which. A fork starts with the current values, as its artifacts do.
 */
export const DesignCommentsDoc = defineDoc<{ items: Record<string, DesignItem> }>({
    kind: "pocket.design-comments",
    version: 1,
    ...rebasedOnDelete,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ items: {} }),
});

/**
 * The surfaces Pi showed in a conversation (`surfaces/`, `extensions/surfaces.ts`): interactive cards, each a flat
 * layout with data and one parked tool call that an action wakes. Singleton: one commit can change it with the signal.
 * `fork: "initial"`: a fork starts with none, because a copy would name a task of another conversation, and a tap in
 * the fork would wake it. Stored data: never rename the kind or change these settings.
 */
export const SurfacesDoc = defineDoc<SurfacesState>({
    kind: "pocket.surfaces",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ seq: 0, items: {} }),
});

/** Fixed human peer-mutation operations admitted on server B (M3 slice 3b.1, §E, rules 45 and 47). */
export type PeerMutationOp = "start" | "message" | "stop" | "archive";

/** Compact start receipt payload (never stores prompt text, host paths, or credentials). */
export type PeerStartReceiptResult = {
    op: "start";
    sessionId: number;
    submissionId?: string;
    /** Safe B-controlled `pocket/...` branch name when started in a B-managed git worktree. */
    worktreeBranch?: string;
    /** True when started in a B-provisioned private offline Gondolin sandbox (never exposes sandboxId). */
    sandboxed?: true;
};

/** Compact message receipt payload (never stores message text or credentials). */
export type PeerMessageReceiptResult = {
    op: "message";
    sessionId: number;
    submissionId: string;
};

/** Compact stop receipt payload. */
export type PeerStopReceiptResult = {
    op: "stop";
    sessionId: number;
    stopped: boolean;
    withdrawn: number;
};

/** Compact archive receipt payload. */
export type PeerArchiveReceiptResult = {
    op: "archive";
    sessionId: number;
    archived: boolean;
    repeating: number;
};

/** Compact transfer receipt payload (never stores transcript text, patches, or host paths). */
export type PeerTransferReceiptResult = {
    op: "transfer";
    sessionId: number;
    importedEntries: number;
    /** Safe B-controlled `pocket/...` branch name when transferred with a B-managed git worktree. */
    worktreeBranch?: string;
};

export type PeerAdmissionOp = PeerMutationOp | "transfer";

export type PeerMutationReceiptResult =
    | PeerStartReceiptResult
    | PeerMessageReceiptResult
    | PeerStopReceiptResult
    | PeerArchiveReceiptResult;

export type PeerAdmissionReceiptResult = PeerMutationReceiptResult | PeerTransferReceiptResult;

/** Explicit durable recovery state for two-phase operations whose side effect spans commits. */
export type PeerPendingRecovery =
    | {
          op: "start";
          sessionId: number;
          initialRequestId: string;
      }
    | {
          op: "stop";
          sessionId: number;
          targetRunTaskId: number | null;
          /** Queued submission ids snapshotted at stop admission so recovery never touches replacements. */
          targetQueuedIds: number[];
          /** Count of queued submissions withdrawn at the acceptance boundary. */
          withdrawn?: number;
          /** Pinned caller peer id so startup/explicit recovery verifies identity without A resending. */
          callerPeerId?: string;
          /** Pinned caller role (`"person"` or `"agent"`) bound to this pending stop. */
          role?: "person" | "agent";
          /** Exact controlled submission IDs bound to this stop (for successor-round verification). */
          expectedSubmissionIds?: string[];
      };

/** One durable peer mutation receipt keyed by `sha256(callerPeerId, linkId, canonicalOpKey)` inside `pocket.sqlite`. */
export type PeerMutationReceipt = {
    op: PeerAdmissionOp;
    /** Pinned caller role (`"person"` or `"agent"`); omitted on legacy M3 human receipts (defaults to `"person"`). */
    role?: "person" | "agent";
    targetSessionId: number | null;
    issuedAtMs: number;
    acceptedAtMs: number;
    intentHash: string;
    status: "pending" | "completed" | "cancelled";
    pending?: PeerPendingRecovery;
    result?: PeerAdmissionReceiptResult;
};

/** Durable running-session reservation / active slot tracked per peer link inside `pocket.sqlite`. */
export type PeerActiveSlot = {
    sessionId: number;
    reservedAtMs: number;
    /** Durable operation key that most recently claimed this slot (or `"live"` if discovered active). */
    reservationKey: string;
    /** True once a live Pi Durable run or queued inbox input has been observed for this slot. */
    trackLive: boolean;
};

/** Per-link cumulative accounting metadata retained alongside B-observed `SpendDoc` balances. */
export type PeerLinkAccounting = {
    principalId: string;
    startsTotal: number;
    messagesTotal: number;
    stopsTotal: number;
    archivesTotal: number;
    transfersTotal?: number;
    lastAdmittedAtMs: number | null;
};

/** Per-link admission, receipt, rate, and running-session state stored inside `PeerAdmissionDoc`. */
export type PeerLinkAdmissionState = {
    principalId: string;
    receipts: Record<string, PeerMutationReceipt>;
    stopReceipts: Record<string, PeerMutationReceipt>;
    /** Unified minimum `issuedAtMs` accepted across all ops/buckets after bounded stop eviction. */
    minIssuedAtMs: number;
    activeSlots: Record<string, PeerActiveSlot>;
    startTimestampsMs: number[];
    messageTimestampsMs: number[];
    accounting: PeerLinkAccounting;
};

/** Staged B-managed peer worktree tracked between pre-creation and Commit 1 for crash-safe orphan cleanup. */
export type PeerStagedWorktree = {
    name: string;
    branch: string;
    path: string;
    source: string;
    linkId: string;
    durableKey: string;
    createdAtMs: number;
};

export type PeerAdmissionState = {
    /** Persisted server-side monotone clock watermark (never moves backward across restarts). */
    monotoneNowMs: number;
    links: Record<string, PeerLinkAdmissionState>;
    /** B-managed worktrees staged before Commit 1 and removed atomically on session attach or orphan sweep. */
    stagedWorktrees?: Record<string, PeerStagedWorktree>;
};

/**
 * Durable B-side peer mutation receipts, monotone clock watermark, running-session slots, and
 * sliding-hour rate state. Lives in `pocket.sqlite` so receipts and effects commit atomically.
 * Stored data: never rename the kind or change its scope.
 */
export const PeerAdmissionDoc = defineDoc<PeerAdmissionState>({
    kind: "pocket.peer-admission",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ monotoneNowMs: 0, links: {} }),
});

/**
 * Pending initial user message for a two-commit peer `start`, stored separately from `PeerAdmissionDoc`
 * receipts (which never carry prompts or host paths). Scoped to the newly created conversation with
 * `fork: "initial"` so forks never inherit it, and cleared atomically on completion, repair, or cancellation.
 */
export type PeerPendingStartInput = {
    linkId: string;
    callerPeerId: string;
    /** Pinned caller role (`"person"` or `"agent"`); omitted on legacy M3 human records (defaults to `"person"`). */
    role?: "person" | "agent";
    durableKey: string;
    initialRequestId: string;
    folderLabel: string;
    canonicalCwd: string;
    model: string;
    /** B-formatted, machine-marked, defanged initial user message text. */
    content: string;
    createdAtMs: number;
    /** True when this start created a B-managed git worktree (never falls back to source cwd). */
    worktree?: boolean;
    /** Safe B-controlled `pocket/...` branch name for a worktree start. */
    worktreeBranch?: string;
    /** B-only pinned canonical git repository root for a worktree start. */
    worktreeSource?: string;
    /** True when this start provisioned a B-internal offline Gondolin sandbox. */
    sandbox?: boolean;
    /** B-internal Gondolin sandbox identifier bound to this start operation. */
    sandboxId?: string;
};

/**
 * Conversation-scoped durable work item holding the intended initial peer start input between Commit 1
 * and Commit 2 so startup or explicit recovery can complete without A resupplying the prompt.
 * Stored data: never rename the kind or change these settings.
 */
export const PeerStartInputDoc = defineDoc<{ pending?: PeerPendingStartInput }>({
    kind: "pocket.peer-start-input",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({}),
});

/**
 * One peer-originated input waiting on the conversation's serialized peer-only delivery line.
 * Kept separate from Pi Durable's `InboxDoc` so peer inputs can never be batched into a model
 * request with a local household payer or a different peer link under `followUpMode: "all"` or
 * `steeringMode: "all"`.
 */
export type PeerQueuedItem = {
    /** Real Pi Durable submission id created in `status: "queued"` at admission. */
    submissionId: number;
    /** Exact peer request id (`peer:<linkId>:<start|msg|astart|amsg>.<key>`). */
    requestId: string;
    linkId: string;
    principalId: string;
    callerPeerId: string;
    /** Pinned caller role (`"person"` or `"agent"`); omitted on legacy M3 human records (defaults to `"person"`). */
    role?: "person" | "agent";
    op: "start" | "message";
    mode: "followUp" | "steer";
    /** B-formatted, machine-marked, defanged peer message text. */
    content: string;
    queuedAtMs: number;
    /**
     * Exact active `GenerationTask` id verified as exclusively belonging to this same live pinned
     * link at steer admission. Only consumed at that exact task's verified safe post-tool boundary;
     * otherwise falls back safely to the normal serialized peer queue after the run ends.
     */
    targetRunTaskId?: number;
};

/**
 * Conversation-scoped durable peer-only input queue drained by `pocket.peer-queue` one payer
 * authority at a time, with `fork: "initial"` so forks never inherit queued peer inputs.
 * Stored data: never rename the kind or change these settings.
 */
export const PeerQueueDoc = defineDoc<{
    items: PeerQueuedItem[];
    /** Background courier task draining `items` into Pi Durable when safe. */
    courier?: number;
}>({
    kind: "pocket.peer-queue",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: [] }),
});

/**
 * Durable A-side source-family proxy record for one remote worker session started by this A source
 * conversation on a paired peer B. Never leaks B's numeric session id into A's transcript; `fork: "initial"`
 * ensures forks start clean and never inherit another conversation's remote workers.
 */
export type PeerWorkerProxy = {
    /** Opaque durable source-bound worker address (`peerw:<16-hex>`). */
    address: string;
    /** Source class that created this proxy (`linked_session` or `pip`). */
    sourceClass: "linked_session" | "pip";
    /** Owner user id on A who originated this worker. */
    requesterId: string;
    /** Pinned outgoing link id on A (32 lowercase hex). */
    linkId: string;
    /** Pinned remote peer id on B. */
    peerId: string;
    /** Sanitized one-line display name of B (display text only; never authorization authority). */
    peerName: string;
    /** Remote session id on B (internal only; never emitted as local `/s/ID`). */
    remoteSessionId: number;
    /** B-approved folder label used to start this worker (no host path). */
    folder: string;
    /** B-approved model spec used to start this worker. */
    model: string;
    /** Sanitized one-line title of the worker. */
    title: string;
    createdAt: number;
    updatedAt: number;
    /** Cached archive flag updated on archive calls or live list refresh. */
    archived?: boolean;
    /**
     * Whether this source initiated a run that may still be active on B. Always cross-checked
     * against live B run identity (`controlledSubmissionIds`) before allowing controlled-run Stop.
     */
    controlledRunActive?: boolean;
    /** Exact unsettled B submission IDs originated by this source (verifiable run identity). */
    controlledSubmissionIds?: string[];
    /** Submission IDs explicitly stopped by manual lead `team stop` (suppresses redundant stop report). */
    suppressedStopSubmissionIds?: string[];
    /**
     * Partial-withdrawal stop records (`0 < withdrawn < tracked`) reconciled once the remaining
     * non-withdrawn IDs in `submissionIds` settle independently via `run.ended`.
     */
    pendingWithdrawnStops?: {
        submissionIds: string[];
        withdrawn: number;
    }[];
    /** Durable A-side follower task id (`pocket.peer-worker-follow`), when live. */
    followTaskId?: number;
    /** Durable B event cursor persisted by this worker's follower across restarts. */
    followCursor?: string;
    /** Whether automatic run-end reports are enabled for this worker. */
    reportEnabled?: boolean;
    /** Monotonic cumulative B-attributed USD spend already counted against this source's budget on A. */
    countedSpendUsd?: number;
    /** Bounded recent durable report delivery keys already delivered to this source (once-only dedup). */
    deliveredReportKeys?: string[];
    /** Durable terminal follower failure reason once ended permanently (e.g. 401/revoke or 24h offline). */
    followTerminalError?: string;
    /** Timestamp when this worker's peer first became unreachable in the current outage streak. */
    offlineSince?: number;
    /** Best-effort cached status from the last live observation. */
    lastStatus?: "working" | "waiting" | "failed" | "stopped" | "idle";
    /** Safe B-controlled `pocket/...` branch name when started in a B-managed git worktree (never a B path). */
    worktreeBranch?: string;
};

/**
 * Conversation-scoped durable A-side registry of owned remote worker proxies (`fork: "initial"`).
 * Stored data: never rename the kind or change these settings.
 */
export const PeerWorkerProxiesDoc = defineDoc<{
    items: Record<string, PeerWorkerProxy>;
}>({
    kind: "pocket.peer-worker-proxies",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/** Compact A-side settled result for a per-tool peer worker mutation (no prompt text or secrets). */
export type PeerWorkerCallResult =
    | {
          op: "start";
          address: string;
          machine: string;
          folder: string;
          model: string;
          title: string;
          submissionId?: string;
          worktreeBranch?: string;
      }
    | {
          op: "message";
          address: string;
          machine: string;
          submissionId: string;
      }
    | {
          op: "stop";
          address: string;
          machine: string;
          stopped: boolean;
          withdrawn: number;
      }
    | {
          op: "archive";
          address: string;
          machine: string;
          archived: boolean;
          repeating: number;
      };

/**
 * Durable A-side per-tool invocation receipt binding `(sourceConversationId, surface, callKey)` to
 * one canonical B operation key, intent hash, pinned link/peer/worker, and compact settled result.
 * Persisted BEFORE any network call so crashes, timeouts, and restarts reuse the exact same key.
 */
export type PeerWorkerCallRecord = {
    op: PeerMutationOp;
    surface: "team" | "pip";
    requesterId: string;
    linkId: string;
    peerId: string;
    /** Canonical `<issuedAtMs>.<id>` operation key sent to B; reused across retries/restarts. */
    operationKey: string;
    /** SHA-256 intent digest binding role, source, surface, link, peer, op, target, and payload. */
    intentHash: string;
    /** Pre-allocated or target durable proxy address (`peerw:<16-hex>`). */
    proxyAddress: string;
    /** Known target remote session id (filled on `start` completion). */
    remoteSessionId?: number;
    /** Immutable stop execution parameters saved at reservation for safe retry/recovery. */
    stopIntent?: {
        expectedSubmissionIds: string[];
        requireControlledRun: boolean;
        /** Whether this Team stop currently holds a `suppressedStopSubmissionIds` reservation. */
        suppressReport?: boolean;
    };
    /** Whether the reserved `start`/`message` wire call carries structured `delegation` (pinned across retries). */
    useDelegation?: boolean;
    status: "pending" | "completed";
    createdAt: number;
    updatedAt: number;
    result?: PeerWorkerCallResult;
};

/**
 * Conversation-scoped durable A-side per-tool peer invocation receipts (`fork: "initial"`).
 * Stored data: never rename the kind or change these settings.
 */
export const PeerWorkerCallsDoc = defineDoc<{
    items: Record<string, PeerWorkerCallRecord>;
}>({
    kind: "pocket.peer-worker-calls",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ items: {} }),
});

/** Safe closed enum describing why a remote worker run was aborted on server B. */
export type PeerRunStopBy =
    "person" | "lead" | "spend" | "interrupt" | "access" | "deadline" | "unknown";

/**
 * One durable B-side terminal run outcome retained per link (7 days / newest 500 per link) for
 * agent orchestration followers (§F, rules 43, 45, 46). Never stores raw tool outputs, tool args,
 * thinking blocks, host paths, or raw provider error strings.
 */
export type PeerDurableRunOutcome = {
    /** Monotonic per-link sequence number (1, 2, ...), durable across B restarts. */
    seq: number;
    /** Remote session id on B (own-origin only for agent followers). */
    sessionId: number;
    /** Effective monotone timestamp when the run ended. */
    at: number;
    outcome: "done" | "failed" | "aborted";
    /** Stable entry anchor on B (answer entry id or last input entry id) for once-only delivery keys. */
    entryId: number | null;
    /** Exact B submission IDs that belonged to this run (verifiable run identity). */
    submissionIds: string[];
    /** Safe closed stop-actor enum when `outcome === "aborted"`. */
    stopBy?: PeerRunStopBy;
    /** Bounded assistant text captured at run end (re-redacted against current HiddenValues at read time). */
    finalText?: string;
    /** Whether `finalText` exceeded the bounded capture cap. */
    finalTextTruncated?: boolean;
    /** Non-negative attributed USD cost spent during this run. */
    runCostUsd: number;
    /** Monotonic cumulative B-attributed USD spend of this session for this link as of run end. */
    sessionSpendUsd: number;
};

/** Per-link durable terminal run-outcome journal on server B. */
export type PeerLinkRunOutcomeJournal = {
    /** Durable random epoch per link lifetime (survives B restarts). */
    epoch: string;
    /** Last assigned sequence number for this link (starts at 0). */
    nextSeq: number;
    /** Highest sequence number evicted by retention (7-day TTL or 500-entry cap); 0 if none. */
    prunedThroughSeq: number;
    /** Retained terminal outcomes, ascending by `seq`. */
    items: PeerDurableRunOutcome[];
    /** Per-session cumulative peer-attributed USD spend tracked for non-negative deltas. */
    sessionSpend: Record<string, number>;
    /**
     * Pre-upgrade durable peer-paid baseline per session (`sessionId -> usd`) for sessions whose
     * historical `sessionSpend` predated atomic `SpendDoc.peerSessions` tracking (0 for new sessions).
     */
    legacySessionSpendBase?: Record<string, number>;
    /** Bounded recent recorded run anchors (`<sessionId>:<anchor>`) preventing duplicate recovery writes. */
    recordedRuns: string[];
};

export type PeerRunOutcomesState = {
    /** Persisted server-side monotone clock watermark (immune to backward clock jumps). */
    monotoneNowMs: number;
    links: Record<string, PeerLinkRunOutcomeJournal>;
};

/**
 * Durable B-side per-link terminal run outcomes, spend watermarks, and cursor state (7 days /
 * newest 500 per link). Stored data: never rename the kind or change its scope.
 */
export const PeerRunOutcomesDoc = defineDoc<PeerRunOutcomesState>({
    kind: "pocket.peer-run-outcomes",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ monotoneNowMs: 0, links: {} }),
});

/** Real Pi Pocket steering roles (`config.ts`: viewers never steer). */
export type DelegationRole = "owner" | "guest";

/** Where a referenced human request came from. Step 1 writes only `"web"` and `"relay"`. */
export type RequestChannel = "web" | "relay" | "schedule" | "watch" | "webhook";

/**
 * Zero-copy pointer to one authoritative person message in this conversation (`delegation.ts`).
 * Never copies message body text into `RequestRefsDoc`: text is sliced from the immutable entry.
 */
export type RequestRef = {
    ref: string;
    submissionId: number;
    entryId?: number;
    by: string;
    name: string;
    role: DelegationRole;
    channel: RequestChannel;
    connector?: string;
    at: number;
    textStart: number;
    textEnd: number;
    attachmentCount: number;
    cut?: true;
    expanded?: true;
    redacted?: true;
    trimmed?: true;
    normalized?: true;
    omittedContext?: true;
    /** Set while a queued message is held or moving through an Interrupt task before re-admission. */
    requeuing?: true;
};

/** Unanswered ref dropped when the active batch exceeded `MAX_REQUEST_REFS`; tracked until settled/answered. */
export type DroppedActiveRef = {
    submissionId: number;
    role: DelegationRole;
    entryId?: number;
    /** Original ref id (`mN`) so Hold/Interrupt requeue, rebind, and genuine discard track this marker. */
    ref?: string;
    /** Set while a dropped queued ref is moving through Hold or Interrupt before re-admission. */
    requeuing?: true;
};

/** Per-conversation index of message refs (`m1`, `m2`, …) and the answered-entry watermark. */
export type RequestRefsState = {
    next: number;
    lastAnsweredEntryId?: number;
    droppedActiveCount?: number;
    droppedActiveOwnerCount?: number;
    /** Exact dropped unanswered submissions tracked through placement/answer/abort. */
    droppedActive?: DroppedActiveRef[];
    /** Overflow counts if more than `MAX_DROPPED_ACTIVE` unanswered refs are evicted at once. */
    droppedActiveOverflow?: { count: number; ownerCount: number };
    items: RequestRef[];
};

/**
 * Index of human-authored messages in a conversation (`delegation.ts`), with character offsets
 * into the immutable stored entries. `fork: "current"` copies the ref index on fork; entries past
 * the fork point are filtered when reading through `Transcripts.visibleEntry`. Stored data: never
 * rename the kind or change these settings.
 */
export const RequestRefsDoc = defineDoc<RequestRefsState>({
    kind: "pocket.request-refs",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ next: 1, items: [] }),
});

/** Resolved verbatim message read from a stored entry or inherited from a lead session. */
export type ResolvedMessage = {
    ref: string;
    from: string;
    role: DelegationRole;
    channel: RequestChannel;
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
    /** Internal Pocket user ID of the original author for consistent cross-hop role checks (never rendered). */
    by?: string;
    /** Internal opaque source identity for cross-sender deduplication (never rendered in envelopes). */
    origin?: string;
    /** Source-local ref before target-local aliasing (never rendered in envelopes). */
    originRef?: string;
};

/** Read-only provenance passed from a lead session to a delegated worker session. */
export type InheritedProvenance = {
    messages: ResolvedMessage[];
    at: number;
    omitted?: number;
    omittedChars?: number;
    /** Maps internal opaque source identities to non-colliding local aliases (`lead`, `lead2`, …). */
    sourceAliases?: Record<string, string>;
};

/** Supported delegated handoff targets gated by Step 2. */
export type HandoffTarget = "team" | "antigravity" | "session";

/** Lifecycle state of a tracked handoff worker. */
export type HandoffStatus = "running" | "finished" | "failed" | "stopped";

/** Lifecycle state of a Step 2 delegation plan. */
export type PlanStatus =
    "pending" | "approved" | "cancelled" | "superseded" | "completed" | "expired";

/** Durable record of a single active or settled delegated handoff in this conversation. */
export type HandoffRecord = {
    workerId: string;
    callKey: string;
    target: HandoffTarget;
    requestRefs: string[];
    notes?: string;
    planId?: string;
    slot?: string;
    /** Set when an unconfirmed follow-up wakes a previously settled planned worker. */
    activeWake?: true;
    status: HandoffStatus;
    startedAt: number;
    endedAt?: number;
};

/** Input specification for one worker slot inside a proposed delegation plan. */
export type PlanSlotInput = {
    slot: string;
    target: HandoffTarget;
    title: string;
    request?: string[];
    notes?: string;
    dependsOn?: string[];
    on?: string;
    peerLinkId?: string;
    peerId?: string;
    model?: string;
    thinking?: string;
    folder?: string;
    worktree?: boolean;
};

/** Approved execution settings pinned on a plan slot and stored on planned call receipts. */
export type ApprovedSlotConfig = {
    target: HandoffTarget;
    on?: string;
    peerLinkId?: string;
    peerId?: string;
    folder?: string;
    model?: string;
    thinking?: string;
    worktree: boolean;
};

export type SlotStatus = "pending" | HandoffStatus;

/** Durable state for one worker slot inside a delegation plan. */
export type PlanSlot = PlanSlotInput & {
    status: SlotStatus;
    dispatchedKey?: string;
    workerId?: string;
    startedAt?: number;
    endedAt?: number;
    /** Number of retries used after `failed` or `stopped` (at most 1 retry). */
    retries?: number;
    /** Previous status before the latest retry reservation, so a failed spawn can roll back cleanly. */
    priorStatus?: "pending" | HandoffStatus;
    /** Set once the slot's first real dispatch was recorded, so retry cannot alter stage handoff. */
    firstDispatched?: true;
    /** Exact stage handoff text pinned by the slot's first dispatch for its single retry. */
    firstStageHandoff?: string;
};

/** Verified relay delivery receipt binding a plan to the exact outbound message that carried it. */
export type PlanRelayState = {
    connector: string;
    routeRevision: string;
    channel: string;
    thread?: string;
    msgId?: string;
    deliveryMode: "inline" | "attachment" | "web_only";
    deliveredFull: boolean;
    sentAt: number;
};

/** Durable Step 2 delegation plan awaiting or holding explicit human confirmation. */
export type DelegationPlan = {
    id: string;
    /** Tool call key (`${taskId}:${callId}`) for idempotent `delegation(action: "propose")` replay. */
    callKey?: string;
    status: PlanStatus;
    summary: string;
    requestRefs: string[];
    planHash: string;
    slots: PlanSlot[];
    requestedBy: string;
    ownerOnly?: true;
    duplicateWarning?: string;
    proposedAt: number;
    expiresAt: number;
    decidedAt?: number;
    decidedBy?: string;
    decidedByName?: string;
    decidedVia?: "web" | "relay";
    /** Optional client operation id recorded on web approval for idempotent retries after commit. */
    approveRequestId?: string;
    /** Optional client operation id recorded on web cancellation for idempotent retries after commit. */
    cancelRequestId?: string;
    relay?: PlanRelayState;
    /** Zero-copy own-ref entry pointers pinned at proposal time so approved slots survive >200 newer refs. */
    pinnedOwnRefs?: RequestRef[];
    /** Inherited message metadata pinned at proposal time so approved slots survive inherited rotation. */
    pinnedInherited?: ResolvedMessage[];
    /** Source conversation origin pinned at proposal time for resolving pinnedOwnRefs. */
    sourceOrigin?: string;
};

/** Stored replay receipt for a handoff call keyed by `${taskId}:${callId}`. */
export type DelegationCallRecord = {
    refs: string[];
    /** Zero-copy ref pointers captured at dispatch so replay survives >200 newer messages. */
    ownRefs?: RequestRef[];
    /** Inherited messages captured at dispatch so replay stays stable if inherited rotates. */
    inheritedMessages?: ResolvedMessage[];
    sourceOrigin?: string;
    notes?: string;
    workerId?: string;
    target?: HandoffTarget;
    planId?: string;
    slot?: string;
    planIndex?: string;
    planSummary?: string;
    planTitle?: string;
    approvedBy?: string;
    approvedVia?: "web" | "relay";
    approvedSlot?: ApprovedSlotConfig;
    stageHandoff?: string;
    ownerOnly?: true;
    omittedGuestCount?: number;
    omittedInherited?: { messages: number; chars: number };
    droppedActiveCount?: number;
    at: number;
};

/** Per-conversation delegation provenance, call receipts, active handoffs, and plans (`delegation.ts`). */
export type DelegationState = {
    inherited?: InheritedProvenance;
    calls: Record<string, DelegationCallRecord>;
    /** Evicted call keys that must fail closed rather than dispatch altered retries. */
    retiredCalls?: string[];
    /**
     * Highest durable `taskId` evicted from `retiredCalls`: any uncached `<taskId>:<callId>` at or
     * below this floor fails closed in O(1) storage.
     */
    retiredTaskFloor?: number;
    /**
     * Set if a non-monotonic (opaque) call key overflowed `retiredCalls`: uncached opaque keys fail
     * closed because prior dispatch can no longer be ruled out.
     */
    retiredOpaqueOverflow?: true;
    /** Monotonic counter for Step 2 plan IDs (`p1`, `p2`, …). */
    nextPlan?: number;
    /** Tracked active and recently settled handoffs in this conversation (bounded to 128). */
    handoffs?: Record<string, HandoffRecord>;
    /** Proposed, approved, and terminal delegation plans (bounded to 32). */
    plans?: Record<string, DelegationPlan>;
    /** Evicted plan proposal call keys that must fail closed rather than create a duplicate plan or supersede a pending one. */
    retiredPlanCalls?: string[];
    /**
     * Highest durable `taskId` evicted from `retiredPlanCalls`: any uncached `<taskId>:<callId>`
     * proposal key at or below this floor fails closed in O(1) storage.
     */
    retiredPlanTaskFloor?: number;
    /**
     * Set if a non-monotonic (opaque) plan proposal call key overflowed `retiredPlanCalls`:
     * uncached opaque proposal keys fail closed because prior proposal can no longer be ruled out.
     */
    retiredPlanOpaqueOverflow?: true;
    /** Idempotency records for typed web approve/cancel decisions keyed by client `requestId` (bounded to 32). */
    typedDecisions?: Record<
        string,
        {
            planId: string;
            decision: "approve" | "cancel";
            wakeText: string;
            at: number;
        }
    >;
    /** Idempotency records for relay approve/cancel decisions keyed by relay `eventId` (bounded to 32). */
    relayDecisions?: Record<
        string,
        {
            planId: string;
            decision: "approve" | "cancel";
            reply: string;
            wakeMessage: string;
            at: number;
        }
    >;
};

/**
 * Per-conversation delegation state (`delegation.ts`): inherited request provenance on delegated
 * sessions and idempotent handoff call receipts (extended additively in step 2). `fork: "initial"`:
 * a fork starts with no handoff or plan state. Stored data: never rename the kind or change these
 * settings.
 */
export const DelegationDoc = defineDoc<DelegationState>({
    kind: "pocket.delegation",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ calls: {} }),
});
