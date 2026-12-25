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

/** `report`: by itself, as its lead has its final report and gave it no more work. */
export type WorktreeReleaseTrigger = "accept" | "archive" | "report";

/** Whether a release holds only while the worker is archived. */
export const needsArchive = (trigger: WorktreeReleaseTrigger | undefined): boolean =>
    trigger !== "accept" && trigger !== "report";

export type WorktreeReleaseHandoff = {
    token: string;
    policyGen: number;
    at: number;
    /** The last entry the lead accepted, up to which it can read the released worker's history. */
    lastEntryId?: number;
    /** Provenance distinguishing explicit lead acceptance from manual/legacy archive. */
    trigger?: WorktreeReleaseTrigger;
    /** The owner asked for it now: it does not wait for its time. */
    now?: true;
    /**
     * 3: made or taken over by a version whose old releases wait until the owner saw the notice of them. 2 (0.37.0 betas)
     * or absent: of an earlier one, so it is such an old release at the next start.
     */
    rule?: 2 | 3;
    /**
     * Of a worker from before the update that removes such workers. True: its time starts once the owner saw the notice of
     * it. False: the owner saw it, and it has at least `NOTICE_MIN_MS` from then.
     */
    unseen?: boolean;
    /** Of an earlier version, and something held it: no notice named it yet. Its time starts once one does. */
    unsaid?: true;
    /** Why the worktree is still there after its time, in words for a person. */
    kept?: string;
    /** Refs of uncommitted work that a try saved before it failed. */
    saved?: string[];
    /** Env files that nobody committed were left out of it. */
    envLeft?: true;
    /** Of 0.37.0 betas: a folder of copied env files, from the data folder. They are deleted now. */
    savedEnv?: string;
};

export type WorktreeReleaseRecord = {
    branch: string;
    source: string;
    at: number;
    state: "releasing" | "released";
    /** Provenance preserved from the release handoff when known; absent on legacy records. */
    trigger?: WorktreeReleaseTrigger;
    /** Reviewed entry ceiling carried from the release handoff through release; absent on legacy records. */
    lastEntryId?: number;
    isolatedPath?: string;
    /** Persistent folder identity proof captured before isolation (`state === "verified"`), used for safe recovery. */
    proof?: ManagedFolderProof;
    handoffToken?: string;
    /**
     * The removal may have begun, so files may be gone: the folder never goes back to its place. The removal goes on,
     * with each check and a new save.
     */
    removing?: true;
    /** Why a removal that began is not finished, or why no look at the branch is possible, in words for a person. */
    kept?: string;
    /**
     * Refs of the uncommitted work that was saved before the removal. Once `branchWork` is `kept`: the branch and refs that
     * have all of its work, when not only the branch has it.
     */
    saved?: string[];
    /** Env files that nobody committed were left out of it. */
    envLeft?: true;
    /** Of 0.37.0 betas: a folder of copied env files, from the data folder. They are deleted now. */
    savedEnv?: string;
    /** The repository that has the branch, as in `Worktree`. Without both, the branch stays: another may have its name. */
    gitDir?: string;
    repoId?: string;
    /** Released by a version before 0.37.0, which kept each branch: its time starts here, once `branchSeen`. */
    branchFrom?: number;
    /** The owner saw the notice of it: `branchFrom` is the time of that. The branch stays until then. */
    branchSeen?: true;
    /**
     * After the removal: whether the branch is gone, or stays as it is not certain that it can go. Absent: not decided yet,
     * or by a version that kept each branch.
     */
    branchWork?: "gone" | "kept";
    /** Where the worktree was: a clone in the scratch folder can have it as its remote. */
    path?: string;
    /** Of a `report` release: what makes the folder again when the worker gets new work. `tip`: once the branch is gone. */
    base?: string;
    tip?: string;
};

export type SessionMeta = {
    title?: string;
    cwd: string;
    createdAt: number;
    updatedAt: number;
    createdBy?: string;
    archived?: boolean;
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
     * The release of a linked worker's worktree, written when its lead accepts or archives it, or the owner archives
     * it, while `worktreeCleanupOnComplete` is enabled. Cleared on unarchive (for an archive), new work, or removal.
     */
    worktreeReleaseHandoff?: WorktreeReleaseHandoff;
    /** Refs with work from before the worktree went by itself and came back, which is not on its branch. */
    worktreeSaved?: string[];
    /** Why a worktree that a lead accepted or archived before 0.37.0 was not released with the update, for a person. */
    worktreeKept?: string;
    /**
     * Durable two-phase completion release record written before isolation/removal so crashes cannot silently
     * fall back to `worktree.source` and later execution fails closed until safe explicit continuation.
     */
    worktreeReleased?: WorktreeReleaseRecord;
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

/** A message that Stop took out of the queue: it waits, and goes to Pi only when someone sends it. */
export type HeldMessage = {
    /** The id of the queued message it was. */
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
    /** It was queued with `onAbort: "keep"` (a linked session's report), and goes out again so. */
    keep?: true;
    heldAt: number;
};

/** The messages a Stop kept from the queue, in their order (`Commands.abort`, `Commands.sendHeld`). */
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

/** What one person named: each workspace's folders, and the order of the list, with folders that have no name in it too. */
export type PersonWorkspaces = {
    items: { id: string; name: string; folders: string[] }[];
    order: string[];
};

/**
 * Workspaces (`workspace-names.ts`), private to each person and shared by their devices. New in 0.37.0; an older Pi
 * Pocket leaves the document as it is.
 */
export const WorkspaceNamesDoc = defineDoc<{ users: Record<string, PersonWorkspaces> }>({
    kind: "pocket.workspace-names",
    version: 1,
    ...rebased,
    scope: "session",
    initial: () => ({ users: {} }),
});

/** One device's open widgets and their places. `layout` is what both apps read (docs/plans/widgets-anywhere.md). */
export type DeviceWidgets = {
    name: string;
    app: "web" | "desktop";
    form: "wide" | "phone";
    updatedAt: number;
    layout: JsonValue;
};

/** Each person's widget layouts, by device (`widget-layouts.ts`). New after 0.37.0; an older Pi Pocket leaves it as it is. */
export const WidgetLayoutsDoc = defineDoc<{
    users: Record<string, Record<string, DeviceWidgets>>;
}>({
    kind: "pocket.widget-layouts",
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
                | { archived: boolean; repeating: number; delayHours?: number }
                | { accepted: boolean; scheduled: boolean; delayHours?: number }
                | { take: boolean }
                | { approvalRequested: true }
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

export type ThingRole = "none" | "viewer" | "participant" | "editor" | "admin";

export type ThingScope = "private" | "shared" | "session";

export type ThingErrorKind = "console" | "uncaught" | "blocked";

export type ThingError = {
    kind: ThingErrorKind;
    text: string;
    at: number;
    by: string;
    name: string;
    writes: boolean;
};

export type ThingVersionMeta = {
    version: number;
    size: number;
    sha256: string;
    createdAt: number;
    by: string;
    taskId?: number;
    callId?: string;
};

/** One saved HTML widget Thing (`things.ts`): global, reusable, versioned, with its own access and shared state. */
export type ThingRecord = {
    id: string;
    kind: "html-widget";
    name: string;
    description?: string;
    ownerId: string;
    scope: ThingScope;
    conversationId?: number;
    grants: Record<string, Exclude<ThingRole, "none">>;
    versions: ThingVersionMeta[];
    newestVersion: number;
    errors?: { version: number; items: ThingError[] };
    /** The agent tool call that created it: a replayed call finds it instead of making another. */
    taskId?: number;
    callId?: string;
    createdAt: number;
    updatedAt: number;
    revision: number;
};

/** Retired with the tool task. Nested widget calls share a task but not a call id. */
export const WidgetCallsDoc = defineDoc<{
    calls: Record<string, { by: string; result: JsonValue }>;
}>({
    kind: "pocket.widget-calls",
    version: 1,
    scope: "task",
    initial: () => ({ calls: {} }),
    ...rebased,
});

/** Every Saved Widget Thing, by id. Global to the server, apart from any conversation. */
export const ThingsDoc = defineDoc<{ items: Record<string, ThingRecord> }>({
    kind: "pocket.things",
    version: 1,
    ...rebasedOnDelete,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** One Thing version's immutable HTML, keyed `<thingId>@<version>`. */
export const ThingBodyDoc = defineDocFamily<{ html: string }, { html: string }>({
    kind: "pocket.thing-body",
    version: 1,
    ...rebased,
    family: true,
    scope: "session",
    initial: (seed) => ({ html: seed.html }),
});

/** One Thing's shared state (`things.ts`): a JSON object and its monotonic revision, independent of HTML versions. */
export const ThingStateDoc = defineDocFamily<
    { value: JsonValue; revision: number; updatedAt: number },
    { value: JsonValue; revision: number; updatedAt: number }
>({
    kind: "pocket.thing-state",
    version: 1,
    checkpointWhen: () => true,
    family: true,
    scope: "session",
    initial: (seed) => ({ value: seed.value, revision: seed.revision, updatedAt: seed.updatedAt }),
});

/** A Thing version shared to anyone with its address (read-only, no sign-in). */
export type ThingShare = {
    thingId: string;
    version?: number;
    by: string;
    createdAt: number;
    expiresAt?: number;
};

/** Public read-only shares of Saved Widget Things, by token. */
export const ThingSharesDoc = defineDoc<{ items: Record<string, ThingShare> }>({
    kind: "pocket.thing-shares",
    version: 1,
    ...rebasedOnDelete,
    scope: "session",
    initial: () => ({ items: {} }),
});

/** One-use signed frame tickets, by SHA-256 hash of their token. Durable, so a restart cannot replay one. */
export type ThingFrameTicket = {
    thingId: string;
    version: number;
    userId: string;
    createdAt: number;
    expiresAt: number;
};

export const ThingFrameTicketsDoc = defineDoc<{ items: Record<string, ThingFrameTicket> }>({
    kind: "pocket.thing-frame-tickets",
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
export type Decision = {
    allow: boolean;
    by: string;
    userId: string;
    at: number;
    ask?: true;
    ownerOnly?: true;
};

/** Who allowed or denied each tool call Lancet Guard asked about, by tool call id. */
export const DecisionsDoc = defineDoc<{ calls: Record<string, Decision> }>({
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

/** A draft belongs to one session, independently of its Plan mode and of any fork or subagent. */
export const PlanDraftDoc = defineDoc<{ text: string; rev: number; by?: string; at?: number }>({
    kind: "pocket.plan-draft",
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ text: "", rev: 0 }),
    // A replacement already contains the full draft. Do not retain earlier large copies as deltas.
    checkpointWhen: () => true,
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
    /** A person asked to stop it while it ran: the watch's stop tells Pi, also when a restart cut that stop off. */
    personStop?: true;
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
 * whose stop report was suppressed by design so startup recovery does not re-report them after later runs. `withdrawn`
 * counts, by the anchor of a failed run's report, the lead's messages withdrawn from the queue for that report (since
 * 0.34.0), so a report tried again after a 409 or a restart still names them.
 */
export const RunFailureDoc = defineDoc<{
    text?: string;
    /** When it failed, for a failure that this process saw. */
    at?: number;
    stop?: RunStop;
    suppressed?: number[];
    withdrawn?: Record<string, number>;
}>({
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

export type CompactionPointAnchor = {
    section: string;
    index: number;
    sources: number[];
    clipped?: number[];
};

export type CompactionEpochAnchor = {
    taskId: number;
    firstKept: number;
    tail: number;
    spanMin?: number;
    spanMax?: number;
    sourceCount: number;
    points: CompactionPointAnchor[];
    at: number;
};

/**
 * Per-conversation structured compaction provenance anchors (entry IDs and bounded counts only; never transcript text
 * or secrets). Pruned on fork past the fork point and ignored past a context reset.
 */
export const CompactionAnchorsDoc = defineDoc<{ epochs: CompactionEpochAnchor[] }>({
    kind: "pocket.compaction-anchors",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ epochs: [] }),
});

/** Reference to one `entry.edits[editIndex]` override without copying any user/replacement text. */
export type RecallEditRef = {
    target: number;
    editEntryId: number;
    editIndex: number;
    action: "omit" | "replace";
    /** Whether a replacement holds an assistant message, which can change the provider of its turn; absent in rows that older builds wrote. */
    assistant?: boolean;
};

/**
 * Run-length compressed provider attribution span within `(latestResetId, watermark]`.
 * `provider === ""` represents a `pi.compaction` epoch barrier (`startId === endId`).
 */
export type RecallProviderSpan = {
    startId: number;
    endId: number;
    provider: string;
};

export type RecallIndexState = {
    /** Conversation ID this index belongs to (`0` until first written; detects unpruned forks). */
    conversationId: number;
    /** Highest entry ID completely reflected in `latestResetId`, `edits`, and `providers` (`0` = unindexed). */
    watermark: number;
    /** Newest `pi.reset` entry ID at or below `watermark` (`0` if none). */
    latestResetId: number;
    /** Chronological `entry.edits` references in `(latestResetId, watermark]` (IDs/indices only, never text). */
    edits: RecallEditRef[];
    /** Run-length compressed provider spans and compaction barriers in `(latestResetId, watermark]`. */
    providers: RecallProviderSpan[];
    /** Set if a hard metadata bound was exceeded, forcing bounded re-verification rather than trusting partial data. */
    overflowed?: true;
};

/**
 * Per-conversation compact, non-text recall control metadata (reset boundary, edit pointers, run-length provider spans).
 * Never stores transcript prose, tool outputs, secrets, or images. Pruned on fork past the fork point.
 */
export const RecallIndexDoc = defineDoc<RecallIndexState>({
    kind: "pocket.recall-index",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({
        conversationId: 0,
        watermark: 0,
        latestResetId: 0,
        edits: [],
        providers: [],
    }),
});
