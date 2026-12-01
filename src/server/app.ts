/**
 * The Pi Pocket server core: one durable Harness over one SQLite file, shared by every session, every subagent, and
 * every connected browser. Browsers attach to a conversation's committed view; nothing a browser sees exists only in
 * memory, except who is connected, who is typing, and which tool calls wait for approval.
 *
 * What people ask of Pi lives in `commands.ts`, the people's side of a session in `collab.ts`, push notifications in
 * `alerts.ts`, provider sign-ins in `providers.ts`, and each conversation's shared live view in `room.ts`.
 */
import { type ManagedFolderProof, ManagedStorage } from "./managed-storage.ts";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
    getAgentDir,
    ModelRuntime,
    resolveModelScopeWithDiagnostics,
    type ProviderConfig,
    SettingsManager,
    type Skill,
} from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    type AgentState,
    type CommitPublication,
    type Conversation,
    type ConversationId,
    type Cursor,
    createRegistry,
    defineExtension,
    type DocumentCommitChange,
    hook,
    ToolTask,
    Harness,
    type HarnessSettings,
    LiveDoc,
    type LiveState,
    ProviderDoc,
    type Registry,
    type Storage,
    type SubmissionRecord,
    type Tx,
    UsageDoc,
    type UsageState,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
    type NodeSqliteDatabase,
    openNodeSqliteDatabase,
} from "@earendil-works/pi-durable/storage/sqlite/node";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { CodingTools, createCodingTools } from "@earendil-works/pi-durable/tools";
import { Alerts } from "./alerts.ts";
import { sweepAssets } from "./artifacts.ts";
import { Attribution, type Missing } from "./attribution.ts";
import { Browsers } from "./browser.ts";
import type { BrowserState } from "./browser/page.ts";
import { Collab, REACTIONS } from "./collab.ts";
import { Commands } from "./commands.ts";
import { ExtensionSessions } from "./extension-sessions.ts";
import { isolatedToolBlock } from "./isolated-workspace.ts";
import { LinkedSessions } from "./linked-sessions.ts";
import { removeAvatar, saveAvatar } from "./avatars.ts";
import { APP_ROOT, ConfigStore, helloUser, modulesWith, type User } from "./config.ts";
import {
    ArtifactAssetDoc,
    ArtifactBodyDoc,
    type ArtifactMeta,
    ArtifactsDoc,
    type ArtifactType,
    AuthorsDoc,
    BackgroundDoc,
    type BackgroundTask,
    BrowserDoc,
    ChatDoc,
    type ChatMessage,
    DecisionsDoc,
    DeletedDoc,
    FolderFavoritesDoc,
    MemoryDoc,
    RunFailureDoc,
    type RemovedSession,
    type SessionMeta,
    SessionsDoc,
    SpendDoc,
    type SubagentRecord,
    SubagentsDoc,
    SurfacesDoc,
    TurnsDoc,
} from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import { ExtensionCommands } from "./extension-commands.ts";
import { ExtensionWebs, mayUse } from "./extension-web.ts";
import { defang, quoted } from "./fence.ts";
import { FolderFavorites } from "./folder-favorites.ts";
import { Gallery } from "./gallery.ts";
import { Goals } from "./goals.ts";
import {
    type ApprovalRequest,
    Approvals,
    type ModelRequestShaper,
    type PocketHost,
    type WebAccess,
    type WorkspaceProvider,
} from "./host.ts";
import { type GuardStatus, LancetGuard } from "./lancet.ts";
import {
    LOCAL_CLASSIFIER_SPEC,
    LocalClassifier,
    type LocalClassifierStatus,
} from "./local-classifier.ts";
import { takeLock } from "./lock.ts";
import { pendingApprovalsFor } from "./pending-approvals.ts";
import { Memory } from "./memory.ts";
import { classifyThrough } from "./classify.ts";
import type { RunOutcomes } from "./extensions/run-outcomes.ts";
import { isThinkingLevel, modelInfo, modelList, resolveModel, THINKING_LEVELS } from "./models.ts";
import { readPending as readPendingUpdate } from "./update-state.ts";
import { Updates } from "./updates.ts";
import { pocketPackage, pocketVersion } from "./versions.ts";
import { serverBuild } from "./build.ts";
import { presentedBuild } from "./entry-presentation.ts";
import { compactionReader } from "./compaction.ts";
import { configureHttp } from "./net.ts";
import { expandHome, workspaceScheme } from "./paths.ts";
import { createPublicFetch } from "./public-fetch.ts";
import { PiSessions } from "./pi-sessions.ts";
import { Hooks } from "./hooks.ts";
import { Inbox, type InboxDelivery } from "./inbox.ts";
import { Pip, PIP_EXTENSION } from "./pip.ts";
import { setComponentSource } from "./surfaces/components.ts";
import { PendingActions } from "./surfaces/pending.ts";
import {
    fromRelay,
    prepareRelay,
    recordEcho,
    recordSent,
    type PreparedRelay,
    type RelayEcho,
    type RelayMessage,
    type RelayReceipt,
    type SurfaceWhere,
} from "./surfaces/relay.ts";
import type { Surface } from "./surfaces/types.ts";
import { PIP_COMPACT_CHOICES, PipCompaction } from "./pip-compact.ts";
import { RepoWatches } from "./repo-watches.ts";
import { snippet } from "./projection.ts";
import { loadPromptTemplates, type PromptTemplate, type SkillCommand } from "./prompts.ts";
import { BASE_THEME, DEFAULT_COLORS, Themes } from "./themes.ts";
import { THEME_ID } from "./themes/format.ts";
import { LimitGate, type LimitTuning } from "./limit-gate.ts";
import {
    canRefreshUsage,
    UsageRefresher,
    UsageStore,
    type UsageProvider,
    type UsageRefreshResult,
    type UsageSnapshot,
} from "./usage.ts";
import {
    RESTART_DEADLINE_CHOICES,
    RESTART_MODES,
    type RestartAsk,
    type RestartBlocker,
    type RestartPending,
    Restarts,
} from "./restart.ts";
import { CacheKeeper } from "./cache-keeper.ts";
import { measureModelStreams } from "./timing.ts";
import { Providers } from "./providers.ts";
import { CustomProviders } from "./custom-providers.ts";
import { type EmbedderMessage, PushStore } from "./push.ts";
import { writeDropInConfig } from "./dropin-config.ts";
import {
    type ExtensionInfo,
    ExtensionLoader,
    linkTypes,
    prepareDropInFolder,
    watchTree,
} from "./reload.ts";
import {
    type Client,
    reportingOf,
    Room,
    ROOM_DOCS,
    type SubagentModel,
    subagentView,
} from "./room.ts";
import { whyUnanswered } from "./subagent-runs.ts";
import { Schedules } from "./schedules.ts";
import { CoreSecrets } from "./secrets.ts";
import { BackgroundTasks } from "./background.ts";
import { readJobSupervision } from "./job-supervision.ts";
import { SessionCleanup } from "./session-cleanup.ts";
import { runStartupPurgeIfScheduled } from "./sqlite-purge.ts";
import { Shares } from "./share.ts";
import { CommandEnvs, HiddenValues, wrapEnv } from "./hidden.ts";
import { TurnNotes } from "./turn-notes.ts";
import { withQuietLimit } from "./deadline.ts";
import { AppEventBus } from "./app-events.ts";
import { changeSettings, shownSettings } from "./extension-settings.ts";
import { ask, browserFor, checkValues } from "./extension-points.ts";
import { PublicLinks } from "./public-links.ts";
import { Shell } from "./shell.ts";
import {
    loadSessionSkills,
    projectDistrusted,
    type ProjectTrust,
    readProjectTrust,
    saveProjectTrust,
    type SkillSources,
    type TrustChoice,
} from "./skills.ts";
import { Spend } from "./spend.ts";
import { Transcripts } from "./transcripts.ts";
import { Watches } from "./watches.ts";
import { Workspace } from "./workspace.ts";

const context = BACKGROUND_CONTEXT;

/** How other devices reach this server, as reported by the launcher (`bin/pi-pocket.js`). */
export type AccessInfo = {
    mode: string;
    label: string;
    /** The address other devices should use, such as a tunnel's public https URL. */
    url?: string;
};

/** The extension module that runs Lancet Guard on tool calls. */
const GUARD_FILE = "guard.ts";
/** How long the server waits, when it stops, for extension modules' cleanups that wait. */
const CLEANUP_LIMIT_MS = 3000;
/** The extension module with the browser tool. While it is off, the Browser panel is off too. */
const BROWSER_FILE = "browser.ts";
const BROWSER_EXTENSION = "pocket-browser";
/** The extension module that is PiP. */
const PIP_FILE = "pip.ts";
/** The extension module with the subagent tool, rebuilt when the models subagents may use change. */
const SUBAGENTS_FILE = "subagents.ts";
/** The hours a run may wait for a provider's limit, as the owner may choose them (0: not at all). */
const LIMIT_WAIT_CHOICES = [0, 1, 6, 12, 24];
/** The most models the owner may allow subagents. */
const MAX_SUBAGENT_MODELS = 50;

/**
 * The most conversations a tab gets live peeks for at once: the sessions on its screen, and the subagents working
 * there, each row asking for its own as the tiles do.
 */
export const MAX_PEEKS = 20;
/**
 * How a run that failed leaves its messages: the model or its provider answered with an error, no model was there to
 * ask, the run broke, or the server stopped while the model answered and no retry was left (`interrupted`, since Pi
 * Durable 1.5). Stopped (`aborted`), cleared (`reset`), and replaced (`stale`) runs did not fail.
 */
const FAILED_RUN = new Set(["model_error", "no_model", "faulted", "interrupted"]);

/** The session list goes to every tab on each change: these bound what it carries. */
const FAILURE_TEXT = 120;

/** The short failure line the session list and extensions share, or none when the run did not fail. */
function failureText(
    status: string,
    reason: string | undefined,
    detail: unknown,
): string | undefined {
    if (status !== "unanswered" || reason === undefined || !FAILED_RUN.has(reason)) {
        return undefined;
    }

    return whyUnanswered(reason, detail).slice(0, FAILURE_TEXT);
}

const ASK_SUBJECT = 200;
const ASK_REASON = 200;
const FAILED_AGENTS = 5;

type SessionAsk = {
    id: string;
    conversationId: number;
    tool: string;
    subject: string;
    reason: string;
    requestedBy?: string;
    form?: true;
    at: number;
    count: number;
};

/** A conversation's subagents document, as far as the app reads it. */
type SubagentsValue = {
    agents?: Record<string, SubagentRecord>;
    outbox?: readonly { name: string }[];
    sending?: { reports: readonly { name: string }[] };
};

type SubagentsOf = { agents: Record<string, SubagentRecord>; reporting: Set<string> };

/** How many sessions the artifacts overview reads at once. */
const OVERVIEW_BATCH = 8;

/** One artifact in the artifacts overview: where it is, and which of its versions is the current one. */
export type ArtifactOverviewEntry = {
    session: number;
    sessionTitle: string;
    id: string;
    title: string;
    type: ArtifactType;
    kind?: "page" | "deck";
    group?: string;
    /** The number of the latest version: the one a person sees first. */
    current: number;
    /** How many versions there are. */
    versions: number;
    size: number;
    updatedAt: number;
};

/** One subagent on the subagents board: the subagents bar's view, the session it works in, and the call it waits on. */
export type SubagentEntry = ReturnType<typeof subagentView> & {
    id: number;
    waiting?: true;
    approval?: { tool: string; subject: string };
};

/** Where a subagent is. Waiting for an approval comes before working: it is working, held up. */
export type SubagentState = "waiting" | "working" | "failed" | "stopped" | "done";

export function subagentState(entry: SubagentEntry): SubagentState {
    if (entry.waiting === true) {
        return "waiting";
    }

    if (entry.busy) {
        return "working";
    }

    return entry.stopped === true ? "stopped" : entry.failed === true ? "failed" : "done";
}

/**
 * On the subagents board, a session's finished subagents (done, stopped, or failed and dealt with) past this many, the
 * oldest, are left out: the session list counts them, and the board says how many more there are. Those that work,
 * wait, failed with nobody dealing with it yet, or have a report on its way always show.
 */
const BOARD_FINISHED = 24;

/** How long a read of Pi's settings serves skills and trust before it is read again. */
const SETTINGS_STALE_MS = 30_000;

/** A session's subagents as the board gets them: all but its oldest finished ones past `BOARD_FINISHED`. */
function forBoard(entries: readonly SubagentEntry[]): SubagentEntry[] {
    const finished = (entry: SubagentEntry) =>
        entry.reporting !== true &&
        (["done", "stopped"].includes(subagentState(entry)) ||
            (subagentState(entry) === "failed" && entry.dealt === true));
    const done = entries.filter(finished);

    if (done.length <= BOARD_FINISHED) {
        return [...entries];
    }

    const when = (entry: SubagentEntry) => entry.answeredAt ?? entry.askedAt ?? 0;
    const kept = new Set(done.sort((a, b) => when(b) - when(a)).slice(0, BOARD_FINISHED));

    return entries.filter((entry) => !finished(entry) || kept.has(entry));
}

/**
 * How many of a session's subagents are in each state, without the empty ones, and how many of those that failed a
 * person dealt with (`dealt`): the rest need someone. Undefined for none at all.
 */
function countSubagents(
    entries: readonly SubagentEntry[],
): (Partial<Record<SubagentState, number>> & { dealt?: number }) | undefined {
    if (entries.length === 0) {
        return undefined;
    }

    const counts: Partial<Record<SubagentState, number>> & { dealt?: number } = {};

    for (const entry of entries) {
        const state = subagentState(entry);

        counts[state] = (counts[state] ?? 0) + 1;

        if (state === "failed" && entry.dealt === true) {
            counts.dealt = (counts.dealt ?? 0) + 1;
        }
    }

    return counts;
}

function failedSubagents(
    entries: readonly SubagentEntry[],
): { name: string; conversationId: number; at: number }[] {
    return entries
        .filter((entry) => subagentState(entry) === "failed" && entry.dealt !== true)
        .sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))
        .slice(0, FAILED_AGENTS)
        .map((entry) => ({
            name: entry.name,
            conversationId: Number(entry.conversationId),
            at: entry.answeredAt ?? 0,
        }));
}

export interface OpenOptions {
    dataDir: string;
    defaultCwd: string;
    supervised: boolean;
    log?: (line: string) => void;
    rotateOwnerToken?: boolean;
    /** Tests register scripted providers here. */
    configureModels?: (models: ModelRuntime) => void;
    /** Tests shorten the limit gate's waits (`limit-gate.ts`). */
    limits?: Partial<LimitTuning>;
    /** Tests inject a fetch for on-demand subscription usage refreshes (`usage.ts`). */
    usageFetch?: typeof fetch;
    /** The clock durable work runs by, such as scheduled messages. Tests move it ahead. */
    now?: () => number;
    /** The browser to run for the Browser panel and tool; null for none. Undefined finds one on this machine. */
    browser?: string | null;
    /** The home folder, whose `.agents/skills/` every session has. Undefined is Pi's: `$HOME`. Tests use their own. */
    home?: string;
    /** Restart the server, as Menu → Restart server does (`main.ts`); undefined where nothing can (tests). */
    restart?: () => void;
    /** Where Pi Pocket's own code is, for its updates; tests give a checkout of their own. */
    appRoot?: string;
}

export class PocketApp {
    readonly config: ConfigStore;
    /** Push subscriptions and their keys; undefined until the server opened. */
    pushStore: PushStore | undefined;
    readonly approvals = new Approvals(
        (id) => this.attribution.requesterOf(id),
        (id, by) => this.steeringUser(id, by) !== undefined,
    );
    readonly guard: LancetGuard;
    readonly localClassifier: LocalClassifier;
    readonly dataDir: string;
    /** The data directory this server opened. Do not authorize or collect uploads under a replacement link. */
    readonly canonicalDataDir: string;
    readonly managedStorage: ManagedStorage;
    readonly defaultCwd: string;
    readonly supervised: boolean;
    readonly startedAt = Date.now();
    readonly #code = serverBuild();

    /**
     * This server's code (`serverBuild`) and how its modules present inputs: sessions a tab keeps, in its memory or on
     * the device, are good for a server of the same build, so they last across a restart but not across new code.
     */
    get build(): string {
        return presentedBuild(this.#code, this.webs.presentations());
    }
    /** Set by the launcher over IPC; undefined when the server runs on its own. */
    access: AccessInfo | undefined;
    harness!: Harness;
    models!: ModelRuntime;
    settings!: SettingsManager;
    loader!: ExtensionLoader;
    readonly commands = new Commands(this);
    readonly extensionCommands = new ExtensionCommands(this);
    readonly linkedSessions = new LinkedSessions(this);
    readonly extensionSessions = new ExtensionSessions(this);
    readonly collab = new Collab(this);
    readonly alerts = new Alerts(this);
    /** Surface actions recorded but not yet delivered to their session (`surfaces/pending.ts`). */
    readonly surfacePending = new PendingActions(this);
    readonly providers = new Providers(this);
    /** OpenAI-compatible endpoints the owner adds in the Providers sheet, kept in Pi's `models.json`. */
    readonly customProviders = new CustomProviders(this);
    /** Model requests that hit a limit wait for it to clear, then go on (`limit-gate.ts`). */
    readonly limits: LimitGate;
    /** What each provider's last response said about its limits (`usage.ts`); only the owner sees it. */
    readonly usage: UsageStore;
    /** On-demand subscription usage refresher with per-provider cooldowns (`usage.ts`). */
    readonly usageRefresher: UsageRefresher;
    /** A restart that waits until no call runs that it would cut off, holding new model requests (`restart.ts`). */
    readonly restarts: Restarts;
    /** Keeps the prompt cache warm while a run waits on a tool call (`cache-keeper.ts`). */
    readonly cacheKeeper: CacheKeeper;
    readonly schedules = new Schedules(this);
    /** Commands Pi runs in the background, watched until they end (`background.ts`). */
    readonly background = new BackgroundTasks(this);
    readonly goals = new Goals(this);
    readonly shell = new Shell(this);
    readonly spend = new Spend(this);
    /** Who Pi works for in each conversation, and who wrote and queued each message. */
    readonly attribution = new Attribution(this);
    /** The conversation's folder: files, the viewer, changes, and uploads. */
    readonly workspace = new Workspace(this);
    /** The conversation's stored history, as people read it. */
    readonly transcripts = new Transcripts(this);
    /** Pi's sessions from the terminal, which the owner can continue here. */
    readonly piSessions = new PiSessions(this);
    /** PiP, the owner's assistant: its conversation, what its tools do, and the follows that report to it. */
    readonly pip = new Pip(this);
    /** PiP's context kept small: compacted sooner than a session's, with summaries of its own (`pip-compact.ts`). */
    readonly pipCompaction = new PipCompaction(this);
    /** Sessions' watches of their pull requests (`watches.ts`). */
    readonly watches = new Watches(this);
    /** PiP's standing orders on GitHub repositories: what happens there goes to PiP or a session (`repo-watches.ts`). */
    readonly repoWatches = new RepoWatches(this);
    /** Webhooks: addresses other services post to, each a message to a session or PiP (`hooks.ts`). */
    readonly hooks = new Hooks(this);
    /** Outside data delivered to a session as a person's message: webhooks, and extensions (`inbox.ts`). */
    readonly inbox = new Inbox(this);
    /** Lessons Pi keeps across sessions, for a project or everywhere. */
    readonly memory = new Memory(this);
    /** Each person's favorite working folders, shared by their devices. */
    readonly folderFavorites = new FolderFavorites(this);
    /** Artifacts published to anyone with their address (`share.ts`), which needs no sign-in. */
    readonly shares = new Shares(this);
    readonly sessionCleanup = new SessionCleanup(this);
    /** Extension modules' pages for anyone with the address (`public-links.ts`), which need no sign-in. */
    readonly publicLinks = new PublicLinks(this);
    /** What happens in the app, for extensions (`app-events.ts`, `host.on`). */
    readonly events = new AppEventBus((line) => this.#log(line));
    /** Values extensions hide from what commands and tools give back (`hidden.ts`, `host.hide`). */
    readonly hidden = new HiddenValues((id) =>
        Number(this.rootOf(id as unknown as ConversationId)),
    );
    /** What extensions add to the environment of each command (`hidden.ts`, `host.commandEnv`). */
    readonly commandEnvs = new CommandEnvs((line) => this.#log(line));
    readonly turnNotes = new TurnNotes(this);
    /** Other people's drop-ins, from a reviewed index: found, installed off, read, updated, removed (`gallery.ts`). */
    readonly gallery = new Gallery(this);
    /** Updates of Pi Pocket itself: the newest release, and updating to it (`updates.ts`). */
    readonly updates: Updates;
    /** Theme folders: the app's look and layout, built in and the owner's (`themes.ts`). */
    readonly themes: Themes;
    /** Each conversation's browser page, which Pi and the people in the conversation share. */
    readonly browsers: Browsers;
    /** What extension modules add to the app: their routes, browser modules, and events (`extension-web.ts`). */
    readonly webs: ExtensionWebs;
    /** Core's own secrets: hidden in every session, and kept from Pi by Lancet Guard (`secrets.ts`). */
    readonly secrets: CoreSecrets;
    #websTimer: NodeJS.Timeout | undefined;
    /** Whose tabs the next `hello` for browser modules goes to: those who may use any of these. */
    readonly #websFor = new Set<WebAccess>();
    /** Whether everyone's tabs must hear `hello` again, for a change to the modules' commands. */
    #websAll = false;
    readonly #clients = new Set<Client>();
    readonly #rooms = new Map<ConversationId, Promise<Room>>();
    readonly #envs = new Map<string, ExecutionEnv>();
    readonly #workspaceProviders = new Map<
        string,
        { token: symbol; provider: WorkspaceProvider }[]
    >();
    readonly #busy = new Map<ConversationId, NonNullable<LiveState["run"]>["taskId"]>();
    /** When each conversation's last run ended, since this server started: peek tiles show sessions done since a look. */
    readonly #endedAt = new Map<ConversationId, number>();
    /**
     * Conversations whose last run ended because the model or provider failed (not stopped by someone), since this
     * server started: the session list marks them until their next run starts.
     */
    readonly #failed = new Map<ConversationId, string>();
    /** How many commands each session runs in the background now (`background.ts`): the list and status line show it. */
    readonly #background = new Map<ConversationId, number>();
    readonly #agents = new Map<ConversationId, AgentState>();

    /** The newest chat message (not activity) of each conversation, for unread dots in the session list. */
    readonly #lastChat = new Map<string, { at: number; userId: string }>();
    /** Subagent conversation → the conversation that spawned it. */
    readonly #parents = new Map<ConversationId, ConversationId>();
    /** Each conversation's subagents, and those with a report on its way to it: for the board and the session list. */
    readonly #subagents = new Map<ConversationId, SubagentsOf>();
    #sessions: Record<string, SessionMeta> = {};
    /** Removed conversations and the only background folders their watches or sweeper may still use. */
    #removed = new Map<string, ManagedFolderProof | undefined>();
    /** The session each removed session was forked from: a live fork still reads its uploads through it. */
    #removedForks = new Map<string, SessionMeta["forkedFrom"]>();
    #sessionsTimer: NodeJS.Timeout | undefined;
    #usageTimer: NodeJS.Timeout | undefined;
    /** The extensions installed now: every conversation runs with them, except PiP's own, which PiP alone selects. */
    #registry: Registry | undefined;
    #unsubscribeCommits: (() => void) | undefined;
    #unsetComponents: (() => void) | undefined;
    #unsubscribeRunEnds: (() => void) | undefined;
    #unsubscribeApprovals: (() => void) | undefined;
    #unsubscribeBrowsers: (() => void) | undefined;
    #lockFile: string;
    #releaseLock: (() => void) | undefined;
    #db: NodeSqliteDatabase | undefined;
    #dbPath: string | undefined;
    #openingStorage: Storage | undefined;
    #restoredThrough = 0;
    #closing: Promise<void> | undefined;
    readonly #log: (line: string) => void;
    readonly #configureModels: ((models: ModelRuntime) => void) | undefined;
    /** Request shapers from the extension modules the owner turned on (`host.shapeModelRequests`). */
    readonly #shapers: ModelRequestShaper[] = [];
    /**
     * Each provider's registrations by extension modules (`host.registerModelProvider`), newest last: the newest is in
     * Pi's runtime, and removing it puts back the one before.
     */
    readonly #modelProviders = new Map<string, { token: symbol; config: ProviderConfig }[]>();
    readonly #appRoot: string;
    readonly #home: string;
    /** The clock durable work runs by. */
    readonly now: () => number;

    private constructor(options: OpenOptions) {
        this.#configureModels = options.configureModels;
        this.#appRoot = options.appRoot ?? APP_ROOT;
        this.#home = options.home ?? (process.env.HOME || homedir());
        this.now = options.now ?? Date.now;
        this.dataDir = options.dataDir;
        this.defaultCwd = options.defaultCwd;
        this.supervised = options.supervised;
        this.updates = new Updates({
            appRoot: this.#appRoot,
            version: pocketVersion(),
            supervised: options.supervised && options.restart !== undefined,
            // The launcher says so when it goes back to the version before a new one that does not start.
            rollback: process.env.PI_POCKET_ROLLBACK === "1",
            npmRollback: process.env.PI_POCKET_NPM_ROLLBACK === "1",
            restart: () => options.restart?.(),
            quiesce: (paused) => this.pauseReloads(paused),
            // An npm update renames the live package while this server runs: its own watchers must let go of it first.
            closeOwnWatchers: (closed) => this.closeOwnWatchers(closed),
            busy: () => this.#busy.size,
            log: (line) => this.#log(line),
            // Releases from somewhere else: a fork's, or a copy of Pi Pocket's repository to try updates on.
            ...(process.env.PI_POCKET_UPDATES_REPO
                ? { repository: process.env.PI_POCKET_UPDATES_REPO }
                : {}),
        });
        this.config = new ConfigStore(options.dataDir);
        this.managedStorage = new ManagedStorage(options.dataDir);
        this.canonicalDataDir = this.managedStorage.canonicalDataDir;
        this.#lockFile = join(options.dataDir, "harness.lock");
        this.#log = options.log ?? ((line) => console.log(line));
        this.cacheKeeper = new CacheKeeper({
            log: (line) => this.#log(line),
            conversationOf: (sessionId) => this.#conversationOfSession(sessionId),
            isRunning: (conversationId) => this.#busy.has(conversationId as ConversationId),
            accountFor: (conversationId) => {
                const id = conversationId as ConversationId;
                const payer = this.spend.payer(id);

                return {
                    check: () => {
                        const person = this.config.userById(payer);

                        if (person === undefined || !this.#busy.has(id)) {
                            return false;
                        }

                        try {
                            this.spend.check(person, id);

                            return true;
                        } catch {
                            return false;
                        }
                    },
                    recordUsage: (message) => this.spend.recordModelUsage(id, payer, message),
                };
            },
        });
        this.usage = new UsageStore({
            changed: () => this.#usageChanged(),
            file: join(options.dataDir, "provider-usage.json"),
            log: (line) => this.#log(line),
        });
        this.usageRefresher = new UsageRefresher({
            store: this.usage,
            getToken: async (providerId, signal) => {
                if (!this.models.isUsingOAuth(providerId)) {
                    return undefined;
                }

                const resolved = await this.models.getAuth(providerId, { signal });

                return resolved?.auth.apiKey;
            },
            ...(options.usageFetch === undefined ? {} : { fetch: options.usageFetch }),
        });
        this.limits = new LimitGate({
            seen: (provider, facts) => this.usage.record(provider, facts),
            hours: () => this.config.limitWaitHours,
            epoch: (provider) => this.providers.signInEpoch(provider),
            conversationOf: (sessionId) => this.#conversationOfSession(sessionId),
            changed: () => this.#limitsChanged(),
            started: (conversationId, view) => this.alerts.limitWait(conversationId, view),
            log: (line) => this.#log(line),
            file: join(options.dataDir, "provider-limits.json"),
            ...(options.limits === undefined ? {} : { tuning: options.limits }),
        });
        this.restarts = new Restarts({
            restart: () => options.restart?.(),
            blockers: () => this.#restartBlockers(),
            conversationOf: (sessionId) => this.#conversationOfSession(sessionId),
            changed: (pending) => this.#restartChanged(pending),
            heldChanged: (ids) => this.#restartHeldChanged(ids),
            log: (line) => this.#log(line),
        });
        this.browsers = new Browsers({
            dataDir: options.dataDir,
            ...(options.browser === undefined ? {} : { executable: options.browser }),
            log: (line) => this.#log(line),
            load: async (id) =>
                (await this.harness.snapshot(
                    BrowserDoc,
                    id as unknown as ConversationId,
                    context,
                )) ?? undefined,
            save: (id, saved) => {
                void this.harness
                    .commit(async (tx) => {
                        const doc = await tx.doc(BrowserDoc, id as unknown as ConversationId);

                        if (saved.url !== undefined && doc.url !== saved.url) {
                            doc.url = saved.url;
                        }

                        const viewport = saved.viewport;

                        if (
                            viewport !== undefined &&
                            JSON.stringify(doc.viewport) !== JSON.stringify(viewport)
                        ) {
                            doc.viewport = { ...viewport };
                        }
                    }, context)
                    .catch((error: unknown) =>
                        this.#log(`browser page not saved: ${describe(error)}`),
                    );
            },
        });
        this.themes = new Themes({
            builtIn: join(APP_ROOT, "web", "themes"),
            dataDir: options.dataDir,
            notify: (message) => this.ownerNotice("warning", message),
            // Everyone's tabs: a theme anyone may have chosen changed, or one came or went.
            changed: () => {
                const lists = { owner: this.themes.list(true), others: this.themes.list(false) };

                for (const client of this.#clients) {
                    client.send(
                        "themes",
                        client.user.role === "owner" ? lists.owner : lists.others,
                    );
                }

                void this.#themeDefaultStillHere();
            },
            log: (line) => this.#log(line),
        });
        this.webs = new ExtensionWebs({
            changed: (access) => this.#websChanged(access),
            deliver: (part, access, event, data, to) => {
                for (const client of this.#clients) {
                    if (
                        (to === undefined || client.user.id === to) &&
                        mayUse(client.user, access)
                    ) {
                        client.send("ext", { module: part.module, event, data });
                    }
                }
            },
            // Everyone's tabs hear the new list in `hello`: commands are for guests too, not by a browser module's access.
            commandsChanged: () => this.#websChanged("all"),
            presentationsChanged: () => {
                // A new build in `hello`: what tabs kept shows the inputs as presented before.
                this.#websChanged("all");

                for (const pending of this.#rooms.values()) {
                    void pending.then(
                        (room) => room.reproject(),
                        () => {},
                    );
                }
            },
            log: (line) => this.#log(line),
            // Something about a module only the owner can mend: their tabs, as what it says can name the server's folders.
            warn: (message) => this.ownerNotice("warning", message),
            links: this.publicLinks,
            settings: (module) => this.config.extensionSettings(module),
        });
        this.#unsetComponents = setComponentSource(() => this.webs.surfaceComponents());
        this.secrets = new CoreSecrets({
            hidden: this.hidden,
            config: this.config,
            dataDir: this.dataDir,
            agentDir: getAgentDir(),
            settingsOf: (module) => this.webs.settingsOf(module),
            log: (line) => this.#log(line),
        });
        this.guard = new LancetGuard(this.dataDir);
        this.guard.protect = (tool, args, cwd) => this.secrets.blocked(tool, args, cwd);
        this.localClassifier = new LocalClassifier(this.dataDir);
    }

    /**
     * A module's model provider goes into Pi's runtime in place of the one in force, and stays until its removal. Pi
     * merges a registration into the one before, so the one before goes first: a new version starts from its own config
     * alone. When Pi refuses the config, the one before comes back and the registration throws.
     */
    #registerModelProvider(provider: string, config: ProviderConfig): () => void {
        const token = Symbol(provider);
        const registrations = this.#modelProviders.get(provider) ?? [];
        const previous = registrations.at(-1);

        if (previous !== undefined) {
            this.models.unregisterProvider(provider);
        }

        try {
            this.models.registerProvider(provider, config);
        } catch (error) {
            if (previous !== undefined) {
                this.models.registerProvider(provider, previous.config);
            }

            throw error;
        }

        // Only once Pi took it: a registration that failed has no removal, and must not stand in for the one before.
        registrations.push({ token, config });
        this.#modelProviders.set(provider, registrations);
        this.#modelProviderChanged(provider);

        return () => this.#removeModelProvider(provider, token);
    }

    /** A registration goes. When it was in force, the one before it (another module's, or an older version's) is back. */
    #removeModelProvider(provider: string, token: symbol): void {
        const registrations = this.#modelProviders.get(provider);
        const index =
            registrations?.findIndex((registration) => registration.token === token) ?? -1;

        if (registrations === undefined || index < 0) {
            return;
        }

        const inForce = index === registrations.length - 1;

        registrations.splice(index, 1);

        if (registrations.length === 0) {
            this.#modelProviders.delete(provider);
        }

        if (!inForce) {
            return;
        }

        this.models.unregisterProvider(provider);
        const before = registrations.at(-1);

        if (before !== undefined) {
            try {
                this.models.registerProvider(provider, before.config);
            } catch (error) {
                this.#log(`Model provider ${provider} could not be put back: ${describe(error)}`);
            }
        }

        this.#modelProviderChanged(provider);
    }

    /** Pi refreshes a provider locally once it changes: tabs get the models it has then, and sessions their state. */
    #modelProviderChanged(provider: string): void {
        if (this.#closing !== undefined) {
            return;
        }

        void this.models
            .refresh({ allowNetwork: false, providers: [provider] })
            .catch((error: unknown) => {
                this.#log(`Model provider ${provider} not refreshed: ${describe(error)}`);
            })
            .finally(() => {
                if (this.#closing === undefined) {
                    this.providers.modelsChanged();
                }
            });
    }

    /**
     * Browser modules came, went, or changed: the tabs of the people they are for hear which to load, once for changes
     * that come together.
     */
    #websChanged(access: readonly WebAccess[] | "all"): void {
        if (this.#closing !== undefined) {
            return;
        }

        if (access === "all") {
            this.#websAll = true;
        } else {
            for (const each of access) {
                this.#websFor.add(each);
            }
        }

        if (this.#websTimer !== undefined) {
            return;
        }

        this.#websTimer = setTimeout(() => {
            const changed = [...this.#websFor];
            const all = this.#websAll;

            this.#websTimer = undefined;
            this.#websFor.clear();
            this.#websAll = false;
            void this.#refreshClients((user) => all || changed.some((each) => mayUse(user, each)));
        }, 50);
    }

    /** While an update moves Pi Pocket's checkout, edited web files and modules load nothing (`updates.ts`). */
    reloadsPaused = false;

    pauseReloads(paused: boolean): void {
        this.reloadsPaused = paused;
        this.loader?.pause(paused);
        this.themes?.pause(paused);
    }

    /** The stop of the `web/` watcher that `watchLiveFiles` made; the loader, the themes, and the browser modules
     * hold their own watchers. */
    #stopWebWatch: (() => void) | undefined;

    /** Whether the live-edit watchers were started (`watchLiveFiles`), so `closeOwnWatchers` makes them again only
     * then. */
    #watchingLive = false;

    /**
     * Start the live-edit watchers: the web files a browser reloads, the extension modules' folder, the themes, and
     * the browser modules' folders. `main.ts` calls this once the server serves; each watcher's owner is here, so
     * `closeOwnWatchers` below can close them all.
     */
    watchLiveFiles(): void {
        if (this.#stopWebWatch) {
            return;
        }

        this.#stopWebWatch = watchTree(
            join(APP_ROOT, "web"),
            (file) => {
                if (!this.reloadsPaused) {
                    this.reloadClients(file);
                }
            },
            (message) => this.ownerNotice("warning", message),
        );
        this.#watchingLive = true;
        this.loader?.watch();
        this.themes?.watch();
    }

    /** Release handles before the package swap; restore them only if this server watched files before. */
    closeOwnWatchers(closed: boolean): void {
        if (closed) {
            this.#stopWebWatch?.();
            this.#stopWebWatch = undefined;
            this.webs.stopWatching();
            this.loader?.stopWatching();
            this.themes?.close();
        } else if (this.#watchingLive) {
            this.watchLiveFiles();
        }
    }

    /** Write a line to the server log. */
    log(line: string): void {
        this.#log(line);
    }

    static async open(options: OpenOptions): Promise<PocketApp> {
        const app = new PocketApp(options);

        try {
            await app.#open(options.rotateOwnerToken);
        } catch (error) {
            if (app.#releaseLock !== undefined) {
                await app.close();
            }

            throw error;
        }

        return app;
    }

    async #open(rotateOwnerToken = false): Promise<void> {
        this.#releaseLock = takeLock(this.#lockFile);

        if (rotateOwnerToken) {
            this.config.rotateOwnerToken();
        }

        try {
            this.pushStore = new PushStore(this.dataDir, (id) => this.config.pushCredential(id));
        } catch (error) {
            this.#log(`Push notifications are off: ${describe(error)}`);
        }

        this.settings = SettingsManager.create(this.defaultCwd);

        try {
            configureHttp(
                this.settings.getHttpIdleTimeoutMs() || 2_147_483_647,
                this.settings.getGlobalSettings().httpProxy,
            );
        } catch (error) {
            this.#log(`HTTP setup failed, using Node defaults: ${describe(error)}`);
        }

        this.models = await ModelRuntime.create();
        // Innermost: observe the adapter payload only after the caller and all extension shapers finish.
        this.cacheKeeper.installPayloadObserver(this.models);
        installRequestShaping(this.models, this.#shapers, this.#log);
        this.providers.modelRefresh.watch(this.models);
        this.#configureModels?.(this.models);
        measureModelStreams(this.models);
        // Outside the timing wrapper: each attempt is timed on its own, not the wait before it.
        this.limits.install(this.models);
        // Outside the limit gate: a request held for a restart has not met a limit yet. Inside the cache keeper, so
        // its keep-alive requests are held too.
        this.restarts.install(this.models);
        // Outermost: it sees each real request finish, and replays it through the wrappers below.
        this.cacheKeeper.install(this.models);
        await this.models.getAvailable().catch(() => []);

        const registry = createRegistry();

        registry.install(await codingTools(this.#log));
        // Durable work of the app itself, whatever extension modules are on.
        registry.install(
            defineExtension({
                name: "pocket-core",
                tasks: [
                    this.commands.resendTask,
                    this.commands.interruptTask,
                    this.shell.task,
                    this.commands.followTask,
                    this.extensionCommands.task,
                ],
                // Core security hooks: isolate untrusted workspaces before tool execution, and hide secrets on results.
                hooks: [
                    hook(ToolTask, {
                        beforeTool: async (call, api, context) => {
                            const agent = await api.snapshot(AgentDoc, api.conversationId, context);
                            const cwd = agent?.cwd ?? this.cwdOf(api.conversationId);

                            if (
                                this.isIsolatedWorkspace(cwd) ||
                                this.isIsolatedConversation(api.conversationId)
                            ) {
                                const block = isolatedToolBlock(call.name, call.arguments);

                                if (block !== undefined) {
                                    return { block };
                                }
                            }

                            return undefined;
                        },
                        afterTool: (_call, result, api) => {
                            // A secret that changed while the tool ran is hidden from its result too.
                            this.secrets.sync();
                            const cleaned = this.hidden.result(result, api.conversationId);

                            return cleaned === result ? undefined : cleaned;
                        },
                    }),
                ],
            }),
        );
        const host: PocketHost = {
            guard: this.guard,
            approvals: this.approvals,
            pendingApprovals: pendingApprovalsFor(this),
            agentDir: getAgentDir(),
            dataDir: this.dataDir,
            pocketVersion: pocketVersion(),
            modelInfo: (spec) => modelInfo(this.models, spec),
            skillPaths: () => {
                try {
                    return this.settings.getSkillPaths();
                } catch {
                    return [];
                }
            },
            skills: (cwd) => this.skills(cwd),
            resolveModel: (spec) => resolveModel(this.models, spec, this.signInNeeded),
            subagentModels: () => this.config.subagentModels,
            modelProblem: (ref, fresh) => this.providers.problem(ref, fresh),
            classifierModel: () => this.config.classifierModel,
            classify: ((request: Parameters<PocketHost["classify"]>[0], signal?: AbortSignal) =>
                classifyThrough(
                    this.models,
                    request,
                    this.config.classifierModel,
                    this.localClassifier,
                    signal,
                )) as PocketHost["classify"],
            registerModelProvider: (provider, config) =>
                this.#registerModelProvider(provider, config),
            registerWorkspaceProvider: (scheme, provider) =>
                this.registerWorkspaceProvider(scheme, provider),
            shapeModelRequests: (shape) => {
                this.#shapers.push(shape);

                return () => {
                    const index = this.#shapers.indexOf(shape);

                    if (index >= 0) {
                        this.#shapers.splice(index, 1);
                    }
                };
            },
            fetchPublic: createPublicFetch(),
            requesterOf: (conversationId) => this.attribution.requesterOf(conversationId),
            roleOf: (personId) => this.config.userById(personId)?.role,
            canSteer: (id, personId) => this.steeringUser(id, personId) !== undefined,
            on: (event, listener) => this.events.on(event, listener),
            ask: (request, askContext) => ask(this, request, askContext, this.#restoredThrough),
            hide: (value) => this.hidden.add(value),
            commandEnv: (provider) => this.commandEnvs.add(provider),
            annotateTurns: (name, annotate) => this.turnNotes.add(name, annotate),
            browser: (conversationId, options) =>
                this.isIsolatedConversation(conversationId)
                    ? Promise.resolve(undefined)
                    : browserFor(
                          this.browsers,
                          () => this.browserOn(),
                          Number(conversationId),
                          options?.open === true,
                      ),
            notice: (level, message, conversationId) => this.notice(level, message, conversationId),
            stopToolCall: (conversationId, callId) => this.stopToolCall(conversationId, callId),
            waitsForLimit: (conversationId) =>
                this.limits.waits().some((wait) => wait.conversationId === Number(conversationId)),
            classifyRunOutcome: (id, answerId, answer) =>
                this.classifyRunOutcome(id, answerId, answer),
            redactHidden: (text, id) => this.hidden.replace(text, id),
            alertOwner: (conversationId, title, body) =>
                this.alerts.ownerAlert(conversationId, title, body),
            heldBack: (conversationId) => this.spend.heldBack(conversationId),
            inbox: Object.freeze({
                deliver: (target: ConversationId, delivery: InboxDelivery) =>
                    this.inbox.deliver(target, delivery),
                deliverCurrent: (
                    target: ConversationId,
                    delivery: InboxDelivery,
                    checkCurrent: () => void,
                ) => this.inbox.deliver(target, delivery, checkCurrent),
            }),
            onLimitsChanged: (listener) => this.spend.onLimitsChanged(listener),
            linkedSessions: this.linkedSessions,
            sessions: this.extensionSessions,
            cwdOf: (conversationId) => this.cwdOf(conversationId),
            schedules: this.schedules,
            sessionCleanup: this.sessionCleanup,
            background: this.background,
            jobSupervision: (id, after) => readJobSupervision(this, id, undefined, after),
            goals: this.goals,
            browsers: this.browsers,
            pip: this.pip,
            pipCompaction: this.pipCompaction,
            watches: this.watches,
            repoWatches: this.repoWatches,
            memory: this.memory,
            surfaces: Object.freeze({
                prepare: (id: ConversationId, surface: string, where: SurfaceWhere) =>
                    prepareRelay(this, id, surface, where),
                confirm: (
                    id: ConversationId,
                    surface: string,
                    prepared: PreparedRelay,
                    receipt: RelayReceipt,
                    isCurrent: () => boolean,
                ) => recordSent(this, id, surface, prepared, receipt, isCurrent),
                echoed: (id: ConversationId, surface: string, messageId: string, echo: RelayEcho) =>
                    recordEcho(this, id, surface, messageId, echo),
                fromRelay: (id: ConversationId, message: RelayMessage) =>
                    fromRelay(this, id, message),
            }),
            gallery: this.gallery,
            updates: this.updates,
            text: Object.freeze({ quoted, defang }),
            thinkingLevels: THINKING_LEVELS,
            toolNames: () =>
                registry
                    .snapshot()
                    .tools()
                    .map(({ tool }) => tool.name),
            restartWhenSafe: async (conversationId, callId, reason) => {
                const requester = this.attribution.requesterOf(conversationId);
                const person =
                    requester === undefined ? undefined : this.config.userById(requester);

                // Only when Pi works for the owner: a guest's Pi must not restart a server that is not theirs.
                if (person?.role !== "owner") {
                    throw new Error(
                        "Only the owner can restart the server, and Pi works for someone else here.",
                    );
                }

                // A subagent's restart would wait for its own session's subagent call, which waits for it.
                if (this.sessionMeta(conversationId) === undefined) {
                    throw new Error(
                        "Only a session can restart the server: say so in your report, and its Pi can.",
                    );
                }

                return this.askRestart(
                    person,
                    "when-safe",
                    { conversationId: Number(conversationId), callId },
                    reason,
                );
            },
        };

        this.#registry = registry;
        const dropIn = join(this.dataDir, "extensions");
        const packageModules = Object.fromEntries(
            Object.keys(pocketPackage.dependencies ?? {}).map((name) => [name, modulesWith(name)]),
        );

        try {
            const refused = prepareDropInFolder(
                dropIn,
                modulesWith("@earendil-works/pi-durable"),
                packageModules,
            );

            // Drop-ins import Pi Pocket's packages without the link: only tools that read the folder miss it.
            if (refused !== undefined) {
                this.#log(`The drop-in folder has no node_modules link: ${describe(refused)}`);
            }
        } catch (error) {
            this.#log(`The drop-in folder cannot be made: ${describe(error)}`);
        }

        try {
            writeDropInConfig(dropIn, packageModules);
        } catch (error) {
            this.#log(`The drop-in folder has no tsconfig.json: ${describe(error)}`);
        }

        try {
            linkTypes(dropIn, join(APP_ROOT, "types", "pocket.d.ts"));
        } catch (error) {
            this.#log(`The drop-in folder has no _pocket.d.ts: ${describe(error)}`);
        }

        this.loader = new ExtensionLoader(
            registry,
            host,
            { builtIn: join(APP_ROOT, "src", "server", "extensions"), dropIn },
            (file) => this.config.extensionChoice(file),
            // What a module's load says can name the server's folders, or quote a provider: the owner's to read.
            { webs: this.webs, notify: (level, message) => this.ownerNotice(level, message) },
        );
        await this.themes.load().catch((error: unknown) => {
            this.#log(`Themes could not be read: ${describe(error)}`);
        });
        // A gallery update the server stopped in the middle of goes back first, so no extension loads half of one, and
        // a theme it had out of its folder is back before the owner's default is checked.
        await this.gallery.recover().catch((error: unknown) => {
            this.#log(`The extension gallery could not check its updates: ${describe(error)}`);
        });
        await this.#themeDefaultStillHere();
        await this.loader.loadAll();

        const dbPath = join(this.dataDir, "pocket.sqlite");
        const db = await openNodeSqliteDatabase(dbPath);

        // Run any owner-scheduled SQLite purge/compaction BEFORE Pi Durable opens so Harness never holds stale caches.
        // Defer when an app update is starting so VACUUM cannot trip the launcher's startup rollback timeout.
        await runStartupPurgeIfScheduled(db, dbPath, this.dataDir, (line) => this.#log(line), {
            defer: readPendingUpdate(this.#appRoot) !== undefined,
        });
        const storage = await SqliteStorage.open(db);

        this.#db = db;
        this.#dbPath = dbPath;
        this.#openingStorage = storage;
        this.harness = await Harness.open(
            storage,
            {
                models: this.models,
                registry,
                settings: this.#harnessSettings(),
                now: this.now,
                env: ({ conversationId, cwd }) =>
                    this.#wrapped(conversationId, cwd ?? this.defaultCwd),
                conversationCreated: async (tx, conversation) => {
                    // Every conversation gets the app's documents up front, so views can read them from the start.
                    await tx.doc(AuthorsDoc, conversation.id);
                    await tx.doc(ArtifactsDoc, conversation.id);
                    await tx.doc(SubagentsDoc, conversation.id);
                },
                onReport: (report) => this.notice("warning", describe(report.error)),
            },
            context,
        );

        this.#openingStorage = undefined;
        const conversations = await this.#recover(storage);

        this.background.startSweeping();
        await this.spend.load(conversations);

        // An observer that throws is detached for good: one commit's error must not stop the app hearing of the rest.
        const commits = this.harness.observeCommits({
            advance: (publication) => {
                try {
                    this.#committed(publication);
                } catch (error) {
                    this.notice("warning", describe(error));
                }
            },
            end: () => {},
        });

        this.#unsubscribeCommits = () => commits.detach();
        this.#unsubscribeRunEnds = this.linkedSessions.watch();
        this.#unsubscribeApprovals = this.approvals.subscribe((id) => {
            void this.#rooms.get(id)?.then(
                (room) => room.schedule(),
                () => {},
            );
            const parent = this.parentOf(id);

            // A subagent's waiting state shows in its parent's subagents bar too.
            if (parent !== undefined) {
                void this.#rooms.get(parent)?.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }

            const root = this.rootOf(id);

            // A subagent's call waits on its session's peek tile too.
            if (root !== id) {
                void this.#rooms.get(root)?.then(
                    (room) => room.schedulePeek(),
                    () => {},
                );
            }

            this.#scheduleSessions();
            this.alerts.announceApprovals();
        });
        // A browser page's address, title, and loading go to the tabs watching its conversation, as they change.
        this.#unsubscribeBrowsers = this.browsers.subscribe((id, state) => {
            const conversationId = id as unknown as ConversationId;

            void this.#rooms.get(conversationId)?.then(
                (room) => {
                    for (const client of room.clients) {
                        client.send("browser", this.#browserEvent(conversationId, state));
                    }
                },
                () => {},
            );
        });

        if (this.guardOn()) {
            void this.guard.warm().catch(() => {});
        }

        if (this.config.classifierModel === LOCAL_CLASSIFIER_SPEC) {
            void this.localClassifier.warm().catch(() => {});
        }

        // Core's secrets are hidden before any work goes on, with the settings the modules that loaded declare.
        this.secrets.sync();
        await this.pip.tuneAll((line) => this.#log(line));
        // A restart must not resume work for a person who no longer has steering access.
        await this.#cancelRevoked(conversations);
        this.harness.resume();
        this.surfacePending.resume();
        void this.sessionCleanup
            .resume()
            .catch((error: unknown) => this.#log(`Removals could not go on: ${describe(error)}`));
        // Asset bytes that a deleted artifact left, if a restart cut its sweep off (`artifacts.ts`).
        void sweepAssets(this).catch((error: unknown) =>
            this.#log(`Unused artifact assets could not be removed: ${describe(error)}`),
        );
    }

    /**
     * What this process keeps in memory about every conversation, read back from storage at startup: which are busy,
     * their agents, chat, subagents, and who Pi works for in each. Authors a crash kept out of the authors documents are
     * written back, in one commit. Returns every conversation's id.
     */
    async #recover(storage: Storage): Promise<ConversationId[]> {
        const newest = await storage.scanTasks({ order: "descending" }, 1, undefined, context);

        this.#restoredThrough = Number(newest.items[0]?.id ?? 0);
        this.#noteRemoved((await this.harness.snapshot(DeletedDoc, context))?.items);
        this.#sessions = { ...((await this.harness.snapshot(SessionsDoc, context))?.items ?? {}) };
        const conversations: ConversationId[] = [];
        const unrecorded = new Map<ConversationId, Missing[]>();
        let cursor: Cursor | undefined;

        do {
            const page = await this.harness.commit(
                (tx) => tx.scanConversations({}, 256, cursor),
                context,
            );

            for (const { id } of page.items) {
                conversations.push(id);
                const live = await this.harness.snapshot(LiveDoc, id, context);

                if (live?.run !== undefined) {
                    this.#busy.set(id, live.run.taskId);
                }

                if (this.#sessions[String(id)] !== undefined) {
                    // The settled submission is what lasted. The failure line is written after it, so a crash can leave
                    // that line missing or stale: this puts it back, or clears it when a run is still going.
                    const failure = await this.#failureOf(storage, id, live);

                    if (failure !== undefined) {
                        this.#failed.set(id, failure);
                    }
                }

                // A compaction that resumes asks the model too: it may wait for a limit.
                if ((live?.compactions?.length ?? 0) > 0) {
                    this.#compacting.add(id);
                }

                const agent = await this.harness.snapshot(AgentDoc, id, context);

                if (agent !== undefined) {
                    this.#agents.set(id, agent as AgentState);
                }

                this.#noteChat(id, (await this.harness.snapshot(ChatDoc, id, context))?.messages);
                const missing = await this.attribution.recover(
                    storage,
                    id,
                    await this.harness.snapshot(AuthorsDoc, id, context),
                );

                if (missing.length > 0) {
                    unrecorded.set(id, missing);
                }

                this.#noteSubagents(id, await this.harness.snapshot(SubagentsDoc, id, context));
                this.#noteBackground(id, await this.harness.snapshot(BackgroundDoc, id, context));
                // An action a restart cut off between its record and its delivery.
                this.surfacePending.note(
                    id,
                    (await this.harness.snapshot(SurfacesDoc, id, context))?.items,
                );
            }

            cursor = page.next;
        } while (cursor !== undefined);

        await this.attribution.repair(unrecorded);

        return conversations;
    }

    /** Every commit, as Pi Durable publishes it: what the app keeps in memory follows it, and so do the open views. */
    #committed(publication: CommitPublication): void {
        let sessionsChanged = false;
        let alreadyPaid = false;
        // How each run in this commit stopped, read before the live document ends it: both land here, in either order.
        const failedNow = new Map<ConversationId, string>();
        const abortedNow = new Set<ConversationId>();

        for (const change of publication.changes) {
            if (change.type !== "submission") {
                continue;
            }

            const text = failureText(change.value.status, change.value.reason, change.value.detail);

            if (text !== undefined) {
                failedNow.set(change.value.conversationId, text);
            } else if (change.value.status === "unanswered" && change.value.reason === "aborted") {
                abortedNow.add(change.value.conversationId);
            }
        }

        // Auxiliary requests pay their captured person in the same commit as usage, in either document order.
        // A commit with both documents must pay every usage change. Normal spend counts never change UsageDoc.
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.record.kind === SpendDoc.definition.kind &&
                change.kind === "change"
            ) {
                this.spend.countedChanged(change.value as { people: Record<string, number> });
                alreadyPaid = true;
            }
        }

        // Usage in a commit is from the work that was going on before it: it is counted before a message the same
        // commit places changes whom Pi works for.
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.record.kind === UsageDoc.definition.kind &&
                change.conversationId !== undefined
            ) {
                this.spend.usageChanged(
                    change.conversationId,
                    change.kind === "change" ? (change.value as UsageState) : null,
                    alreadyPaid,
                );

                // A team's top session with a limit shows the team's spend: it follows a linked session's too.
                const root = this.rootOf(change.conversationId);
                const top = this.spend.teamRoot(root);

                if (top !== root && this.#sessions[String(top)]?.budget !== undefined) {
                    void this.#rooms.get(top)?.then(
                        (room) => room.schedule(),
                        () => {},
                    );
                }
            }
        }

        for (const change of publication.changes) {
            if (change.type === "document") {
                if (this.#documentCommitted(change, failedNow, abortedNow)) {
                    sessionsChanged = true;
                }
            } else if (change.type === "submission") {
                this.attribution.submissionCommitted(change.value);

                // A run that failed because its provider's sign-in could not be renewed marks that provider; one that
                // was answered shows its provider works, and a mark it had (signed in again in Pi's terminal app, say)
                // is asked again.
                if (change.value.status === "unanswered" && change.value.reason === "model_error") {
                    this.providers.runFailed(change.value.detail);
                } else if (change.value.status === "done") {
                    const provider = this.#agents.get(change.value.conversationId)?.model?.provider;

                    if (provider !== undefined) {
                        this.providers.runAnswered(provider);
                    }
                }

                // Its run failed: the commit that settles it ends the run too, so the list hears of both at once.
                // The line is stored too, so the next process still knows; a new run clears that record.
                const text = failedNow.get(change.value.conversationId);

                if (
                    text !== undefined &&
                    this.#sessions[String(change.value.conversationId)] !== undefined &&
                    !this.#failed.has(change.value.conversationId)
                ) {
                    this.#failed.set(change.value.conversationId, text);
                    this.#storeRunFailure(change.value.conversationId, text);
                    sessionsChanged = true;
                }
            }
        }

        if (sessionsChanged) {
            this.#scheduleSessions();
        }
    }

    /**
     * Pi started work in session `id` at `at`: it moves up the list, as a message sent there does, whatever started it
     * (a scheduled message, a subagent's report, a message sent again after a restart). One moved up since `at` (a
     * message through `Commands.submit` moves it too) is left as it is. A commit listener may not commit, so this commits
     * after it.
     */
    #movedUp(id: ConversationId, at: number): void {
        setImmediate(() => {
            this.harness
                .commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (meta !== undefined && meta.updatedAt < at) {
                        meta.updatedAt = Date.now();
                    }
                }, context)
                .catch((error: unknown) => this.log(`session not moved up: ${describe(error)}`));
        });
    }

    /** A document changed: the views that show it update. True when the session list changed too. */
    #documentCommitted(
        change: Extract<DocumentCommitChange, { type: "document" }>,
        failedNow: ReadonlyMap<ConversationId, string>,
        abortedNow: ReadonlySet<ConversationId>,
    ): boolean {
        const kind = change.record.kind;
        const id = change.conversationId;
        // A retired document reads as none.
        const value = change.kind === "change" ? change.value : null;
        let sessionsChanged = false;

        if (
            kind === BackgroundDoc.definition.kind &&
            id !== undefined &&
            this.#noteBackground(id, value as { items: Record<string, BackgroundTask> } | null)
        ) {
            sessionsChanged = true;
        }

        if (kind === "pi.live" && id !== undefined) {
            const run = (value as LiveState | null)?.run;
            const wasBusy = this.#busy.has(id);
            const busy = run !== undefined;

            if (run !== undefined) {
                this.#busy.set(id, run.taskId);
            } else {
                this.#busy.delete(id);
            }

            // A compaction asks the model too (an idle session's manual one has no run): it may wait for a limit.
            if (((value as LiveState | null)?.compactions?.length ?? 0) > 0) {
                this.#compacting.add(id);
            } else {
                this.#compacting.delete(id);
            }

            if (busy !== wasBusy) {
                const session = Number(this.rootOf(id));
                const failure = busy ? undefined : (failedNow.get(id) ?? this.#failed.get(id));
                const outcome =
                    failure !== undefined ? "failed" : abortedNow.has(id) ? "aborted" : "done";

                // For extensions (`host.on`): PiP's runs are its person's alone.
                if (this.#sessions[String(session)]?.pip === undefined) {
                    this.events.emit(busy ? "run.started" : "run.ended", {
                        conversationId: Number(id),
                        session,
                        ...(busy
                            ? {}
                            : {
                                  outcome,
                                  ...(failure === undefined ? {} : { failure }),
                              }),
                    });
                }

                if (busy) {
                    // A new run starts over: whether it fails is its own to say.
                    this.#failed.delete(id);
                    this.#storeRunFailure(id, undefined);

                    if (this.#sessions[String(id)] !== undefined) {
                        this.#movedUp(id, Date.now());
                    }
                }

                sessionsChanged = true;
                this.alerts.runChanged(id, busy, failure, outcome === "aborted");

                if (!busy) {
                    this.surfacePending.free(id);
                    this.spend.runEnded(id);
                    // No request follows the last tool call of a run that ended or was stopped (PiP's runs too).
                    this.cacheKeeper.runEnded(Number(id));
                    this.pipCompaction.runEnded(id);

                    if (this.#sessions[String(id)] !== undefined) {
                        this.#endedAt.set(id, Date.now());
                    }
                }

                // A parent shows its subagents' busy state.
                for (const pending of this.#rooms.values()) {
                    void pending.then((room) => {
                        if (
                            Object.values(room.subagents).some(
                                (record) => record.conversationId === id,
                            )
                        ) {
                            room.schedule();
                        }
                    });
                }
            }
        } else if (kind === "pi.agent" && id !== undefined) {
            if (value !== null) {
                this.#agents.set(id, value as AgentState);
            }

            const parent = this.#parents.get(id);

            // A subagent's row in its parent's subagents bar shows its model.
            if (parent !== undefined) {
                void this.#rooms.get(parent)?.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }

            sessionsChanged = true;
        } else if (kind === SessionsDoc.definition.kind) {
            const before = this.#sessions;

            this.#sessions = {
                ...((value as { items?: Record<string, SessionMeta> } | null)?.items ?? {}),
            };
            sessionsChanged = true;
            this.#sessionEvents(before, this.#sessions);

            // Views show a session's title, limit, and worktree from here.
            for (const pending of this.#rooms.values()) {
                void pending.then(
                    (room) => room.schedule(),
                    () => {},
                );
            }
        } else if (kind === DeletedDoc.definition.kind) {
            this.#noteRemoved((value as { items?: Record<string, RemovedSession> } | null)?.items);

            for (const client of [...this.#clients]) {
                if (
                    client.conversationId !== undefined &&
                    !this.canSee(client.user, client.conversationId)
                ) {
                    this.#evict(client, "This session was removed.");
                }

                for (const peek of client.peeks ?? []) {
                    if (!this.canSee(client.user, peek)) {
                        client.peeks?.delete(peek);
                        this.#unpeek(client, peek);
                    }
                }
            }
        } else if (kind === FolderFavoritesDoc.definition.kind) {
            this.folderFavorites.committed(value as { users: Record<string, string[]> } | null);
        } else if (kind === MemoryDoc.definition.kind) {
            this.memory.committed();
        } else if (ROOM_DOCS.has(kind) && id !== undefined) {
            if (kind === ChatDoc.definition.kind) {
                if (this.#noteChat(id, (value as { messages?: ChatMessage[] } | null)?.messages)) {
                    sessionsChanged = true;
                }
            } else if (kind === SurfacesDoc.definition.kind) {
                this.alerts.announceSurfaces(
                    id,
                    (value as { items?: Record<string, Surface> } | null)?.items,
                );
                this.surfacePending.note(
                    id,
                    (value as { items?: Record<string, Surface> } | null)?.items,
                );
            } else if (kind === SubagentsDoc.definition.kind) {
                this.#noteSubagents(id, value as SubagentsValue | null);
                // The list counts each session's subagents, and the board lists them.
                sessionsChanged = true;
            }

            void this.#rooms.get(id)?.then(
                (room) => room.setDoc(kind, value as Record<string, unknown> | null),
                () => {},
            );

            if (kind === TurnsDoc.definition.kind) {
                for (const pending of this.#rooms.values()) {
                    void pending.then(
                        (room) => {
                            if (room.id !== id && this.rootOf(room.id) === id) {
                                room.setDoc(kind, value as Record<string, unknown> | null);
                            }
                        },
                        () => {},
                    );
                }
            }
        }

        return sessionsChanged;
    }

    /** How model requests stream here: Pi's timeout and retries. Pi Durable's requests and PiP's summaries use them. */
    streamSettings(): { timeoutMs: number; maxRetryDelayMs?: number; maxRetries?: number } {
        const read = <T>(get: () => T): T | undefined => {
            try {
                return get();
            } catch {
                return undefined;
            }
        };

        const provider = read(() => this.settings.getProviderRetrySettings());
        const idle = read(() => this.settings.getHttpIdleTimeoutMs()) ?? 300_000;

        return {
            timeoutMs: provider?.timeoutMs ?? (idle === 0 ? 2_147_483_647 : idle),
            ...(provider?.maxRetryDelayMs === undefined
                ? {}
                : { maxRetryDelayMs: provider.maxRetryDelayMs }),
            ...(provider?.maxRetries === undefined ? {} : { maxRetries: provider.maxRetries }),
        };
    }

    #harnessSettings(): HarnessSettings {
        const settings = this.settings;

        const safe = <T>(read: () => T): T | undefined => {
            try {
                return read();
            } catch {
                return undefined;
            }
        };

        const registry = () => this.#registry;
        const stream = () => this.streamSettings();
        // Every model Pi knows, so each gets room for its summary when Pi's settings set no reserve (`compaction.ts`).
        const compaction = compactionReader(
            settings,
            (line) => this.#log(line),
            () => safe(() => this.models.getModels()) ?? [],
        );

        return {
            // A phase can wait for hours without changing state; repeated process kills must not park it.
            restartLimit: Infinity,
            // Every installed extension, in install order, but PiP's: its tools and prompt are for its conversation only,
            // which selects it by name (`pip.ts`).
            get extensions() {
                return registry()
                    ?.snapshot()
                    .installed()
                    .filter((extension) => extension.name !== PIP_EXTENSION);
            },
            get stream() {
                return stream();
            },
            get compaction() {
                return safe(compaction) ?? {};
            },
            get retry() {
                return safe(() => settings.getRetrySettings()) ?? {};
            },
            // Every message that waits goes in at once, so a queue of agents' messages and reports costs one turn, not
            // one each. Pi's own setting, when the owner set one, still wins.
            get steeringMode() {
                return safe(() => settings.getSettings().steeringMode) ?? "all";
            },
            get followUpMode() {
                return safe(() => settings.getSettings().followUpMode) ?? "all";
            },
        } as HarnessSettings;
    }

    /** What changed in the session list, as events for extensions (`host.on`). PiP's conversations send none. */
    #sessionEvents(before: Record<string, SessionMeta>, after: Record<string, SessionMeta>): void {
        const deactivated = new Set<string>();

        for (const [key, meta] of Object.entries(before)) {
            if (after[key] === undefined && meta.pip === undefined) {
                this.events.emit("session.removed", { conversationId: Number(key) });

                if (meta.cwd !== undefined) {
                    deactivated.add(meta.cwd);
                }
            }
        }

        for (const [key, meta] of Object.entries(after)) {
            const was = before[key];
            const conversationId = Number(key);

            if (meta.pip !== undefined) {
                continue;
            }

            if (was === undefined) {
                this.events.emit("session.created", {
                    conversationId,
                    cwd: meta.cwd,
                    ...(meta.createdBy === undefined ? {} : { createdBy: meta.createdBy }),
                    ...(meta.forkedFrom === undefined ? {} : { forkedFrom: meta.forkedFrom.id }),
                    ...(meta.linkedFrom === undefined ? {} : { linkedFrom: meta.linkedFrom.id }),
                });
                continue;
            }

            if ((meta.title ?? "") !== (was.title ?? "") && meta.title !== undefined) {
                this.events.emit("session.renamed", { conversationId, title: meta.title });
            }

            if ((meta.archived === true) !== (was.archived === true)) {
                this.events.emit("session.archived", {
                    conversationId,
                    archived: meta.archived === true,
                });

                if (meta.archived === true && meta.cwd !== undefined) {
                    deactivated.add(meta.cwd);
                }
            }
        }

        if (deactivated.size > 0) {
            const activeCwds = new Set(
                Object.values(after)
                    .filter((meta) => meta.pip === undefined && meta.archived !== true)
                    .map((meta) => meta.cwd),
            );

            for (const cwd of deactivated) {
                if (!activeCwds.has(cwd)) {
                    this.#disposeWorkspace(cwd);
                }
            }
        }
    }

    #disposeWorkspace(cwd: string): void {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        if (provider?.disposeWorkspace === undefined) {
            return;
        }

        void Promise.resolve()
            .then(() => provider.disposeWorkspace!(cwd))
            .catch((error: unknown) => {
                this.#log(`Workspace dispose failed for ${cwd}: ${describe(error)}`);
            });
    }

    registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void {
        if (
            !/^[a-z][a-z0-9+.-]+$/i.test(scheme) ||
            typeof provider?.env !== "function" ||
            typeof provider?.resolveCwd !== "function" ||
            (provider.isolated !== undefined && typeof provider.isolated !== "boolean") ||
            (provider.disposeWorkspace !== undefined &&
                typeof provider.disposeWorkspace !== "function") ||
            (provider.unavailable !== undefined && typeof provider.unavailable !== "function")
        ) {
            throw new Error("Invalid workspace provider registration");
        }

        const key = scheme.toLowerCase();
        const token = Symbol(key);
        const registrations = this.#workspaceProviders.get(key) ?? [];

        registrations.push({ token, provider });
        this.#workspaceProviders.set(key, registrations);
        this.refreshViews();

        return () => {
            const live = this.#workspaceProviders.get(key);
            const index = live?.findIndex((entry) => entry.token === token) ?? -1;

            if (index >= 0) {
                live!.splice(index, 1);

                if (live!.length === 0) {
                    this.#workspaceProviders.delete(key);
                }

                this.refreshViews();
            }
        };
    }

    workspaceScheme(cwd: string): string | undefined {
        return workspaceScheme(cwd);
    }

    /**
     * Why a session on `cwd` cannot accept new work now (e.g. a deleted sandbox or disabled workspace provider),
     * or undefined when the workspace is available.
     */
    workspaceUnavailable(cwd: string): string | undefined {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return undefined;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        if (provider === undefined) {
            return scheme === "gondolin"
                ? "Gondolin sandboxes are turned off in Extensions."
                : undefined;
        }

        return typeof provider.unavailable === "function" ? provider.unavailable(cwd) : undefined;
    }

    /**
     * Whether `cwd` belongs to an isolated sandbox workspace. Unregistered URI schemes fail closed as isolated so
     * disabling or reloading a sandbox provider never exposes host tools.
     */
    isIsolatedWorkspace(cwd: string): boolean {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return false;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        return provider === undefined || provider.isolated === true;
    }

    /** Whether a conversation (or its root session, for subagents) runs in an isolated sandbox workspace. */
    isIsolatedConversation(id: ConversationId): boolean {
        const root = this.rootOf(id);

        return (
            this.isIsolatedWorkspace(this.cwdOf(id)) ||
            (root !== id && this.isIsolatedWorkspace(this.cwdOf(root)))
        );
    }

    /** A workspace URI reaches a provider's machines and keys: they are the owner's. */
    requireWorkspaceOwner(user: User, cwd: string): void {
        if (user.role !== "owner" && this.workspaceScheme(cwd.trim()) !== undefined) {
            throw new HttpError(403, "Only the owner can use a remote workspace.");
        }
    }

    async resolveCwd(cwd: string, signal?: AbortSignal): Promise<string> {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return this.workspace.checkDirectory(cwd);
        }

        const registration = this.#workspaceProviders.get(scheme)?.at(-1);

        // 400, not 503: an unknown scheme and a provider module that is off look the same here.
        // Only the owner can fix either one, and a retry does not help.
        if (registration === undefined) {
            throw new HttpError(
                400,
                `No workspace provider is registered for URI scheme ${scheme}`,
            );
        }

        signal?.throwIfAborted();
        const canonical = await registration.provider.resolveCwd(cwd, signal);

        if (this.#workspaceProviders.get(scheme)?.at(-1)?.token !== registration.token) {
            throw new HttpError(
                409,
                `Workspace provider ${scheme} changed while resolving the workspace URI`,
            );
        }

        signal?.throwIfAborted();

        if (typeof canonical !== "string" || this.workspaceScheme(canonical) !== scheme) {
            throw new Error(`Workspace provider ${scheme} returned an invalid canonical URI`);
        }

        return canonical;
    }

    /** Where a conversation's commands run: its folder here, or its workspace provider's env. */
    envFor(id: ConversationId): ExecutionEnv {
        return this.#wrapped(id, this.cwdOf(id));
    }

    /** A folder's environment, with what extensions add to each command and hide from its output in this session. */
    #wrapped(id: ConversationId, cwd: string): ExecutionEnv {
        // Each command hides core's secrets as they are now.
        this.secrets.sync();

        return withQuietLimit(
            wrapEnv(
                this.#env(cwd),
                Number(id),
                cwd,
                this.isIsolatedWorkspace(cwd) ? undefined : this.commandEnvs,
                this.hidden,
            ),
            () => this.background.commandQuietMs,
        );
    }

    #env(cwd: string): ExecutionEnv {
        const scheme = this.workspaceScheme(cwd);

        if (scheme !== undefined) {
            const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

            if (provider === undefined) {
                throw new Error(`No workspace provider is registered for URI scheme ${scheme}`);
            }

            return provider.env(cwd);
        }

        let env = this.#envs.get(cwd);

        if (env === undefined) {
            env = new NodeExecutionEnv({ cwd });
            this.#envs.set(cwd, env);
        }

        return env;
    }

    // ─── Clients ────────────────────────────────────────────────────────────

    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void {
        this.#log(`[${level}] ${message}`);

        for (const client of this.#clients) {
            // Server-wide notices can name other sessions' folders: people invited to one session do not get them. One
            // about PiP reaches the tabs with its panel open too: the panel has no notices of its own.
            const reaches =
                conversationId === undefined
                    ? client.user.sessions === undefined
                    : (client.conversationId === conversationId ||
                          client.pip?.conversationId === conversationId) &&
                      this.canSee(client.user, conversationId);

            if (reaches) {
                client.send("notice", { level, message });
            }
        }
    }

    /** Stop one running tool call, alone: its task is aborted, and its run goes on with the result that says so. */
    async stopToolCall(id: ConversationId, callId: string): Promise<boolean> {
        const live = await this.harness.snapshot(LiveDoc, id, context);
        const slot = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].find(
            (each) => each.callId === callId && each.status === "running",
        );

        if (slot?.taskId === undefined) {
            return false;
        }

        await this.harness.abortTask(slot.taskId, context);

        return true;
    }

    /** A notice for the owner's tabs alone: about what only they may change. */
    ownerNotice(level: "info" | "warning" | "error", message: string): void {
        this.#log(`[${level}] ${message}`);

        for (const client of this.#clients) {
            if (client.user.role === "owner") {
                client.send("notice", { level, message });
            }
        }
    }

    /** Conversations with a compaction going: its request may wait for a limit too. */
    readonly #compacting = new Set<ConversationId>();

    /** The conversation whose generation or compaction sends requests under a provider session id: only those wait. */
    async #conversationOfSession(sessionId: string): Promise<number | undefined> {
        for (const id of new Set([...this.#busy.keys(), ...this.#compacting])) {
            const mine = await this.harness
                .snapshot(ProviderDoc, id, context)
                .catch(() => undefined);

            if (mine?.sessionId === sessionId) {
                return Number(id);
            }
        }

        return undefined;
    }

    /** Conversations that were in a wait for a limit, or are now: their views and the session list show the change. */
    #limitWaiting = new Set<number>();

    #limitsChanged(): void {
        this.#usageChanged();

        const now = new Set(this.limits.waits().map((wait) => wait.conversationId));
        const changed = new Set([...this.#limitWaiting, ...now]);

        this.#limitWaiting = now;

        for (const id of changed) {
            const conversation = id as unknown as ConversationId;

            // A subagent's wait shows in its session's subagents bar too.
            for (const room of new Set([conversation, this.rootOf(conversation)])) {
                void this.#rooms.get(room)?.then(
                    (open) => open.schedule(),
                    () => {},
                );
            }
        }

        if (changed.size > 0) {
            this.#scheduleSessions();
        }
    }

    // ─── Restart when safe ──────────────────────────────────────────────────

    /**
     * Ask for a restart: as the owner's setting says, or `mode`. One Pi asks for (`agent`) always waits for what runs,
     * its own call aside. 409 when Pi Pocket runs without its launcher, which is what restarts it.
     */
    async askRestart(
        user: User,
        mode: unknown,
        agent?: { conversationId: number; callId: string },
        reason?: string,
    ): Promise<{ restarting: boolean; pending?: RestartPending }> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can restart the server");
        }

        if (!this.supervised) {
            throw new HttpError(
                409,
                "Start Pi Pocket with bin/pi-pocket.js to restart from the app.",
            );
        }

        if (mode !== undefined && mode !== "now" && mode !== "when-safe") {
            throw new HttpError(400, 'mode must be "now" or "when-safe"');
        }

        const chosen: RestartAsk["mode"] =
            agent !== undefined ? "when-safe" : (mode ?? this.config.restart);
        const deadline = this.config.restartDeadlineMinutes;

        return this.restarts.ask({
            mode: chosen,
            by: user.id,
            ...(deadline > 0 ? { deadlineMinutes: deadline } : {}),
            ...(agent === undefined ? {} : { agent: true }),
            ...(reason === undefined ? {} : { reason }),
        });
    }

    /** The owner ends a restart that waits: held requests go on. */
    cancelRestart(user: User): boolean {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        return this.restarts.cancel();
    }

    /** The owner chooses what Menu → Restart server does, and how long a restart that waits waits at most. */
    async setRestartSettings(user: User, mode: unknown, deadlineMinutes: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (mode !== undefined && !RESTART_MODES.includes(mode as never)) {
            throw new HttpError(400, `restart must be one of ${RESTART_MODES.join(", ")}`);
        }

        if (
            deadlineMinutes !== undefined &&
            (typeof deadlineMinutes !== "number" ||
                !RESTART_DEADLINE_CHOICES.includes(deadlineMinutes))
        ) {
            throw new HttpError(
                400,
                `restartDeadlineMinutes must be one of ${RESTART_DEADLINE_CHOICES.join(", ")}`,
            );
        }

        if (mode !== undefined) {
            this.config.restart = mode as "immediate" | "when-safe";
        }

        if (deadlineMinutes !== undefined) {
            this.config.restartDeadlineMinutes = deadlineMinutes as number;
        }

        await this.#refreshClients((each) => each.role === "owner");
    }

    /**
     * The calls a restart now would cut off: in each conversation with a run going (subagents and linked sessions are
     * conversations of their own), each running call, nested ones too, of a tool that is not replay-safe. A tool that is
     * gone from the registry counts as not safe, as Pi Durable treats it.
     */
    async #restartBlockers(): Promise<RestartBlocker[]> {
        const out: RestartBlocker[] = [];

        for (const id of [...this.#busy.keys()]) {
            const live = await this.harness.snapshot(LiveDoc, id, context);
            const running = [...(live?.tools ?? []), ...(live?.nestedTools ?? [])].filter(
                (slot) => slot.status === "running",
            );

            if (running.length === 0) {
                continue;
            }

            const conversation = await this.harness.conversation(id, context);
            const agent = await conversation?.agent(context);
            const safe = new Set(
                [...(agent?.tools ?? []), ...(agent?.callable ?? []), ...(agent?.deferred ?? [])]
                    .filter((tool) => tool.replay === "safe")
                    .map((tool) => tool.name),
            );

            for (const slot of running) {
                if (!safe.has(slot.name)) {
                    out.push({ conversationId: Number(id), callId: slot.callId, tool: slot.name });
                }
            }
        }

        return out;
    }

    /** What the owner's tabs show of a restart that waits (Menu), or nothing. */
    #restartChanged(pending: RestartPending | undefined): void {
        for (const client of this.#clients) {
            if (client.user.role === "owner") {
                client.send("restart", pending ?? null);
            }
        }
    }

    /** A conversation's model request began or ended its wait for a restart: its live line says so. */
    #restartHeldChanged(ids: number[]): void {
        for (const id of ids) {
            const conversation = id as unknown as ConversationId;

            for (const room of new Set([conversation, this.rootOf(conversation)])) {
                void this.#rooms.get(room)?.then(
                    (open) => open.schedule(),
                    () => {},
                );
            }
        }
    }

    /** Every open view builds itself again: what it shows from outside its documents changed (a model's sign-in). */
    refreshViews(): void {
        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.schedule(),
                () => {},
            );
        }
    }

    /** A provider came or went, or its sign-in changed: the owner's tabs get the usage list again. */
    providersChanged(): void {
        this.#usageChanged();
    }

    /** Every connected tab. */
    get clients(): ReadonlySet<Client> {
        return this.#clients;
    }

    /** Tell every browser to reload, after a web file changed. */
    reloadClients(file: string): void {
        for (const client of this.#clients) {
            client.send("reload", { file });
        }
    }

    /**
     * Start sending a tab its events. The tab may close during the waits here (opening a room, or the guard's status
     * right after a restart, when every browser reconnects at once): `detach` has then run, and the tab must not be added.
     */
    async attach(client: Client): Promise<void> {
        const arriving = !this.#online(client.user.id);

        this.#clients.add(client);
        const hello = await this.hello(client.user);

        if (!this.#clients.has(client)) {
            return;
        }

        client.send("hello", this.#helloFor(client, hello));
        this.#sendSessions(client, this.sessions(client.user));
        this.#sendPip(client);
        this.#sendUsage(client);

        if (client.user.role === "owner" && this.themes.failure !== undefined) {
            client.send("notice", { level: "warning", message: this.themes.failure });
        }

        if (arriving) {
            this.#peopleChanged(client.user.id);
        }

        await this.#enter(client);
    }

    /**
     * Show a tab another session, or none (the list), on the connection it has (`connection`, the id its `hello`
     * carried): it leaves the room of the one it showed, and gets what the new one has as a new connection would, with
     * what it kept of it (`have`). No new connection means no hello, session list, or PiP state again, and nobody sees
     * this person leave and come back. `switched` goes first: every event of a session after it is the new one's. A switch
     * numbered `seq` below one already taken arrived late, and is dropped. False when no such connection is open (it
     * closed, or the server started again): the tab connects again instead.
     */
    switchTo(
        user: User,
        connection: string,
        id: ConversationId | undefined,
        have: Client["have"],
        seq: number,
    ): boolean {
        let found = false;

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            found = true;

            if (seq <= (client.switchSeq ?? -Infinity)) {
                continue;
            }

            client.switchSeq = seq;
            const previous = client.conversationId;

            if (previous !== undefined) {
                this.#leaveRoom(client, previous);
            }

            client.conversationId = id;

            if (have === undefined) {
                delete client.have;
            } else {
                client.have = have;
            }

            client.send("switched", { seq, conversationId: id ?? null });
            void this.#enter(client);

            if (id === undefined) {
                this.#scheduleSessions();
            }
        }

        return found;
    }

    /**
     * Put a tab in the room of the session it shows (`client.conversationId`), and send it what that session has: its
     * view, chat, notes, and browser. A later switch while the room opens wins: this one then leaves nothing behind.
     */
    async #enter(client: Client): Promise<void> {
        const visit = (client.visit = (client.visit ?? 0) + 1);
        const id = client.conversationId;

        if (id === undefined) {
            return;
        }

        if (!this.canSee(client.user, id)) {
            client.send("missing", {
                conversationId: id,
                message: "This session is not shared with you.",
            });
            // Keep the tab for app-wide events only: nothing about that conversation reaches it, and it is not "there".
            client.conversationId = undefined;

            return;
        }

        try {
            const room = await this.room(id);

            if (!this.#clients.has(client) || client.visit !== visit) {
                this.releaseRoom(room);

                return;
            }

            // The person's access can change while the room opens (`setAccess` evicts only tabs already there): asked
            // again now, as nothing of the session has gone yet.
            if (!this.canSee(client.user, id)) {
                this.releaseRoom(room);
                client.conversationId = undefined;
                client.send("missing", {
                    conversationId: id,
                    message: "This session is no longer shared with you.",
                });

                return;
            }

            room.keepOpen();
            room.clients.add(client);
            room.push(client, true);
            client.send("chat", { conversationId: room.id, full: true, messages: room.chat });
            client.send("notes", { conversationId: room.id, ...room.notes });
            // Also while the browser is off: turned on later, the panel has its state at once.
            client.send(
                "browser",
                this.#browserEvent(room.id, this.browsers.state(Number(room.id))),
            );

            for (const other of room.clients) {
                if (other !== client) {
                    room.push(other, false);
                }
            }

            room.pushPresence();
            this.#scheduleSessions();
        } catch (error) {
            if (client.visit === visit) {
                client.send("missing", { conversationId: id, message: describe(error) });
            }
        }
    }

    detach(client: Client): void {
        if (!this.#clients.delete(client)) {
            return;
        }

        for (const id of client.peeks ?? []) {
            this.#unpeek(client, id);
        }

        client.peeks = undefined;
        this.#closePip(client);

        if (!this.#online(client.user.id)) {
            this.#peopleChanged(client.user.id);
        }

        if (client.conversationId === undefined) {
            return;
        }

        this.#leaveRoom(client, client.conversationId);
    }

    /** Take a tab out of a conversation's room: the others see it go, and the room closes once no tab is left. */
    #leaveRoom(client: Client, id: ConversationId): void {
        void this.#rooms.get(id)?.then(
            (room) => {
                if (!room.clients.delete(client)) {
                    return;
                }

                if (!room.has(client.user.id)) {
                    room.setTyping(client.user.id, null);
                }

                room.pushPresence();
                room.schedule();
                this.#scheduleSessions();
                this.releaseRoom(room);
            },
            () => {},
        );
    }

    /**
     * The sessions a connection shows as peek tiles on its screen now, and the subagents its subagents bar shows. Each
     * gets short `peek` updates while it stays there; the rest stop, and their views close as they do when the last tab
     * leaves. Conversations this person may not see are left out. `connection` is the id its `hello` carried. A list
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setPeeks(user: User, connection: string, ids: readonly ConversationId[], seq?: number): void {
        // Sessions, and the subagents of sessions: the subagents bar shows what each does now.
        const wanted = new Set(
            ids
                .filter(
                    (id) =>
                        this.#sessions[String(this.rootOf(id))] !== undefined &&
                        this.canSee(user, id),
                )
                .slice(0, MAX_PEEKS),
        );

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.peekSeq ?? -Infinity)) {
                    continue;
                }

                client.peekSeq = seq;
            }

            const had = client.peeks ?? new Set<ConversationId>();

            client.peeks = new Set(wanted);

            for (const id of had) {
                if (!wanted.has(id)) {
                    this.#unpeek(client, id);
                }
            }

            for (const id of wanted) {
                if (!had.has(id)) {
                    void this.#peek(client, id);
                }
            }
        }
    }

    async #peek(client: Client, id: ConversationId): Promise<void> {
        let room: Room;

        try {
            room = await this.room(id);
        } catch {
            // A session that is gone has no tile to show.
            return;
        }

        // The tab left, or scrolled the tile away, while the view opened.
        if (!this.#clients.has(client) || client.peeks?.has(id) !== true) {
            this.releaseRoom(room);

            return;
        }

        // Scrolled away and back while the view opened: the first of the two calls added it already.
        if (room.peekers.has(client)) {
            return;
        }

        room.keepOpen();
        room.peekers.add(client);
        room.pushPeek(client);
    }

    #unpeek(client: Client, id: ConversationId): void {
        void this.#rooms.get(id)?.then(
            (room) => {
                if (room.peekers.delete(client)) {
                    this.releaseRoom(room);
                }
            },
            () => {},
        );
    }

    /**
     * A tab opened or closed its PiP panel. While it is open, the tab gets PiP's conversation as `pipview` events, from a
     * view of its own beside the one the tab shows, and counts as looking at PiP, so its answers push nothing. Opening
     * makes this person's PiP the first time. A request numbered `seq` below one already taken arrived late, and is
     * dropped.
     */
    async setPip(user: User, connection: string, on: boolean, seq?: number): Promise<void> {
        const id = on ? await this.pip.ensure(user) : undefined;

        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.pipSeq ?? -Infinity)) {
                    continue;
                }

                client.pipSeq = seq;
            }

            if (client.pip !== undefined && client.pip.conversationId !== id) {
                this.#closePip(client);
            }

            if (id !== undefined && client.pip === undefined) {
                void this.#openPip(client, id);
            }
        }

        // Made just now: the tab learns its id from the PiP state.
        this.#scheduleSessions();
    }

    async #openPip(tab: Client, id: ConversationId): Promise<void> {
        const panel: Client = {
            id: tab.id,
            user: tab.user,
            connection: tab.connection,
            conversationId: id,
            get visible() {
                return tab.visible;
            },
            // The same code shows it: what the tab understands, the panel does.
            ...(tab.protocol === undefined ? {} : { protocol: tab.protocol }),
            sentEntries: new Set<number>(),
            orderKey: "",
            // Only the view: the panel has no chat, notes, or browser of its own.
            send: (event, data) => {
                if (event === "view") {
                    tab.send("pipview", data);
                }
            },
        };

        tab.pip = panel;
        let room: Room;

        try {
            room = await this.room(id);
        } catch (error) {
            if (tab.pip === panel) {
                tab.pip = undefined;
            }

            this.#log(`PiP's view did not open: ${describe(error)}`);

            return;
        }

        // The tab left, or closed the panel, while the view opened.
        if (!this.#clients.has(tab) || tab.pip !== panel) {
            this.releaseRoom(room);

            return;
        }

        room.keepOpen();
        room.clients.add(panel);
        room.push(panel, true);
    }

    #closePip(tab: Client): void {
        const panel = tab.pip;

        tab.pip = undefined;

        if (panel?.conversationId !== undefined) {
            this.#leaveRoom(panel, panel.conversationId);
        }
    }

    /**
     * The usage the owner sees: each connected provider (a sign-in or a key) with what its last response said about its
     * limits, and whether the limit gate holds it. Nothing is asked of any provider.
     */
    usageSnapshot(): UsageSnapshot {
        const now = Date.now();
        const known = new Map<
            string,
            { id: string; name: string; kind: UsageProvider["kind"]; refreshable?: true }
        >();
        const kindOf = (id: string): UsageProvider["kind"] =>
            this.models.isUsingOAuth(id) ? "subscription" : "key";

        const entryOf = (id: string, name: string) => {
            const kind = kindOf(id);

            return {
                id,
                name,
                kind,
                ...(canRefreshUsage(id, kind) ? { refreshable: true as const } : {}),
            };
        };

        for (const provider of this.providers.list(true)) {
            if (provider.configured) {
                known.set(provider.id, entryOf(provider.id, provider.name));
            }
        }

        // A provider that answered but is not listed as signed in (a key in the environment) still has numbers.
        for (const id of this.usage.seen()) {
            if (!known.has(id)) {
                known.set(id, entryOf(id, this.models.getProvider(id)?.name ?? id));
            }
        }

        const gates = this.limits.gates().filter((gate) => gate.scope !== "request");

        return {
            at: now,
            providers: [...known.values()].map((provider) => {
                const mine = gates.filter((gate) => gate.provider === provider.id);
                const reach = (gate: (typeof mine)[number]) => gate.resetAt ?? gate.until;
                const whole = mine
                    .filter((gate) => gate.scope !== "model" || gate.modelId === undefined)
                    .sort((a, b) => b.until - a.until)[0];
                const single = new Map<
                    string,
                    { modelId: string; until: number; reason: string }
                >();

                for (const gate of mine) {
                    if (gate.scope === "model" && gate.modelId !== undefined) {
                        const before = single.get(gate.modelId);

                        if (before === undefined || reach(gate) > before.until) {
                            single.set(gate.modelId, {
                                modelId: gate.modelId,
                                until: reach(gate),
                                reason: gate.reason,
                            });
                        }
                    }
                }

                return this.usage.view(
                    provider,
                    whole === undefined ? undefined : { until: reach(whole), reason: whole.reason },
                    [...single.values()],
                );
            }),
        };
    }

    /** The owner's usage, or undefined for anyone else: those who may open Providers may see it. */
    usageFor(user: User): UsageSnapshot | undefined {
        return user.role === "owner" ? this.usageSnapshot() : undefined;
    }

    /** Fetch fresh usage on demand for configured subscription providers (or one named provider), subject to cooldown. */
    async refreshUsage(providerId?: string, signal?: AbortSignal): Promise<UsageRefreshResult> {
        const refreshable = this.usageSnapshot()
            .providers.filter((provider) => provider.refreshable === true)
            .map((provider) => provider.id);
        const targets =
            providerId === undefined ? refreshable : refreshable.filter((id) => id === providerId);
        const outcome = await this.usageRefresher.refresh(targets, signal);

        return { ...this.usageSnapshot(), ...outcome };
    }

    /** Something about usage changed: the owner's tabs get it, at most once each 1.5 seconds. */
    #usageChanged(): void {
        if (this.#usageTimer !== undefined || this.#closing !== undefined) {
            return;
        }

        this.#usageTimer = setTimeout(() => {
            this.#usageTimer = undefined;
            let snapshot: UsageSnapshot | undefined;

            for (const client of this.#clients) {
                if (client.user.role === "owner") {
                    snapshot ??= this.usageSnapshot();
                    this.#sendUsage(client, snapshot);
                }
            }
        }, 1_500);
        this.#usageTimer.unref();
    }

    /** Send an owner's tab the usage, unless it is what the tab last got (apart from the time). */
    #sendUsage(
        client: Client,
        snapshot: UsageSnapshot | undefined = this.usageFor(client.user),
    ): void {
        if (snapshot === undefined || client.user.role !== "owner") {
            return;
        }

        const json = JSON.stringify(snapshot.providers);

        if (json !== client.usageSent) {
            client.usageSent = json;
            client.send("usage", snapshot);
        }
    }

    /** Send a tab its person's PiP state, unless it is what the tab last got. */
    #sendPip(client: Client): void {
        const json = JSON.stringify(this.pip.state(client.user));

        if (json !== client.pipSent) {
            client.pipSent = json;
            client.send("pip", JSON.parse(json) as unknown);
        }
    }

    /** A tab was hidden or shown: hidden tabs show their person as away, and let push notifications through. */
    setVisible(user: User, tab: string, visible: boolean): void {
        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.id !== tab || client.visible === visible) {
                continue;
            }

            client.visible = visible;
            const id = client.conversationId;

            if (id !== undefined) {
                void this.#rooms.get(id)?.then(
                    (room) => room.pushPresence(),
                    () => {},
                );
            }
        }
    }

    #online(userId: string): boolean {
        for (const client of this.#clients) {
            if (client.user.id === userId) {
                return true;
            }
        }

        return false;
    }

    /**
     * Send a notification to this person's embedders (apps that show Pi Pocket and its notifications
     * themselves), over their live connections: Web Push cannot reach them. Each connected one gets
     * it; the embedder shows one per tag. Returns how many got it.
     */
    notifyEmbedders(userId: string, message: EmbedderMessage): number {
        // Web Push clips; an embedder takes the same, and the whole call for an approval.
        message = {
            ...message,
            title: message.title.slice(0, 200),
            body: message.body.slice(0, 1000),
        };
        let sent = 0;

        for (const client of this.#clients) {
            if (client.user.id === userId && client.embedder !== undefined) {
                client.send(client.embedder, message);
                sent += 1;
            }
        }

        return sent;
    }

    /** Whether an embedder that shows notifications is connected, optionally for one person. */
    hasEmbedders(userId?: string): boolean {
        for (const client of this.#clients) {
            if (
                client.embedder !== undefined &&
                (userId === undefined || client.user.id === userId)
            ) {
                return true;
            }
        }

        return false;
    }

    /** Is this person looking at this conversation right now, in a visible tab? */
    watching(userId: string, id: ConversationId): boolean {
        for (const client of this.#clients) {
            if (
                client.user.id === userId &&
                (client.conversationId === id || client.pip?.conversationId === id) &&
                client.visible !== false
            ) {
                return true;
            }
        }

        return false;
    }

    /** Change someone's name: shown at once on their messages, in the people lists, and on their avatar. */
    rename(user: User, name: string): void {
        this.config.updateUser(user.id, { name });
        this.#peopleChanged();

        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.has(user.id) && room.pushPresence(),
                () => {},
            );
        }
    }

    /** Set (bytes) or clear (undefined) someone's picture; everyone's lists show it at once. */
    setAvatar(user: User, bytes: Buffer | undefined): void {
        if (bytes === undefined) {
            removeAvatar(this.dataDir, user.id);
            this.config.updateUser(user.id, { avatar: undefined });
        } else {
            saveAvatar(this.dataDir, user.id, bytes);
            this.config.updateUser(user.id, { avatar: Date.now() });
        }

        this.#peopleChanged();

        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.has(user.id) && room.pushPresence(),
                () => {},
            );
        }
    }

    /** Someone came, went, or changed: remember when they were last here and tell everyone. */
    #peopleChanged(userId?: string): void {
        if (userId !== undefined && this.config.userById(userId) !== undefined) {
            // Only a timestamp: a full disk must not stop the server on every connect and close.
            try {
                this.config.updateUser(userId, { lastSeen: Date.now() });
            } catch (error) {
                this.#log(`last seen not saved: ${describe(error)}`);
            }
        }

        for (const client of this.#clients) {
            client.send("users", this.people(client.user));
        }
    }

    /**
     * The people with access to this server as `viewer` may see them: who is online now, and when the others were last
     * here. People invited to one session see only those who share it, and not which sessions others are limited to.
     */
    people(viewer: User) {
        const scope = viewer.sessions;

        return this.config.users
            .filter(
                (each) =>
                    scope === undefined ||
                    each.sessions === undefined ||
                    each.sessions.some((id) => scope.includes(id)),
            )
            .map((each) => ({
                id: each.id,
                name: each.name,
                role: each.role,
                ...(each.avatar === undefined ? {} : { avatar: each.avatar }),
                online: this.#online(each.id),
                ...(each.lastSeen === undefined ? {} : { lastSeen: each.lastSeen }),
                ...(each.sessions === undefined || scope !== undefined
                    ? {}
                    : { sessions: each.sessions.map(Number) }),
            }));
    }

    // ─── Access ─────────────────────────────────────────────────────────────

    /** A session's conversations: itself and the subagents under it that are known here. */
    conversationsOf(root: ConversationId): ConversationId[] {
        return [
            ...new Set([
                root,
                ...[...this.#agents.keys()].filter((id) => this.rootOf(id) === root),
            ]),
        ];
    }

    /** The conversation that spawned a subagent's; undefined for any other conversation. */
    parentOf(id: ConversationId): ConversationId | undefined {
        return this.#parents.get(id);
    }

    /** The session a conversation belongs to: itself, or the session its subagent chain started from. */
    rootOf(id: ConversationId): ConversationId {
        let current = id;

        for (let depth = 0; depth < 32; depth++) {
            const parent = this.#parents.get(current);

            if (parent === undefined) {
                return current;
            }

            current = parent;
        }

        return current;
    }

    /**
     * People invited to one session see only that session and its subagents. A PiP is its own person's alone: its tools
     * act as them, so anyone else who could write to it would act as them too.
     */
    canSee(user: User, id: ConversationId): boolean {
        const root = this.rootOf(id);

        if (this.#removed.has(String(root)) || this.#removed.has(String(id))) {
            return false;
        }

        const pip = this.#sessions[String(root)]?.pip;

        if (pip !== undefined && pip !== user.id) {
            return false;
        }

        return user.sessions === undefined || user.sessions.includes(String(root));
    }

    /** Resolve the recorded person again before deferred work acts. A removed session or person grants no access. */
    steeringUser(id: ConversationId, personId: string | undefined): User | undefined {
        const person = personId ? this.config.userById(personId) : undefined;

        return person !== undefined &&
            (person.role === "owner" || person.role === "guest") &&
            this.sessionMeta(this.rootOf(id)) !== undefined &&
            this.canSee(person, id)
            ? person
            : undefined;
    }

    requireSee(user: User, id: ConversationId): void {
        if (!this.canSee(user, id)) {
            throw new HttpError(404, "This session is not shared with you.");
        }
    }

    /** Viewers read, chat, and react; they never make Pi do anything. */
    requireSteer(user: User): void {
        if (user.role === "viewer") {
            throw new HttpError(
                403,
                "You can view this session but not steer Pi. Ask the owner for steering rights.",
            );
        }
    }

    /** While take turns is on, only the driver sends to Pi or changes its settings. */
    async requireDriver(id: ConversationId, user: User, tx?: Tx): Promise<void> {
        this.requireSteer(user);
        const root = this.rootOf(id);
        const turns =
            tx === undefined
                ? await this.harness.snapshot(TurnsDoc, root, context)
                : await tx.doc(TurnsDoc, root);

        if (turns?.on !== true || turns.driver === user.id) {
            return;
        }

        const driver = turns.driver === undefined ? undefined : this.config.userById(turns.driver);

        throw new HttpError(
            409,
            driver === undefined
                ? "Take turns is on: take the wheel first."
                : `${driver.name} is driving. Ask to drive first.`,
        );
    }

    #noteChat(id: ConversationId, messages: readonly ChatMessage[] | undefined): boolean {
        const last = messages?.findLast((message) => message.kind !== "event");
        const key = String(id);
        const before = this.#lastChat.get(key);

        if (last === undefined) {
            return this.#lastChat.delete(key);
        }

        if (before?.at === last.at && before.userId === last.userId) {
            return false;
        }

        this.#lastChat.set(key, { at: last.at, userId: last.userId });

        return true;
    }

    /**
     * Count the commands a session runs in the background, starting ones too. While their extension is off no watch
     * settles a task whose process died, so only a task with a live process counts. True when the count changed.
     */
    #noteBackground(
        id: ConversationId,
        doc: { items: Record<string, BackgroundTask> } | null | undefined,
    ): boolean {
        const watched = this.background.running;
        const running = Object.values(doc?.items ?? {}).filter(
            (item) =>
                (item.status === "running" || item.status === "starting") &&
                (watched || this.background.alive(id, item)),
        ).length;

        if (running === (this.#background.get(id) ?? 0)) {
            return false;
        }

        if (running === 0) {
            this.#background.delete(id);
        } else {
            this.#background.set(id, running);
        }

        return true;
    }

    #noteSubagents(id: ConversationId, doc: SubagentsValue | null | undefined): void {
        const agents = doc?.agents ?? {};

        for (const record of Object.values(agents)) {
            this.#parents.set(record.conversationId, id);
        }

        if (Object.keys(agents).length === 0) {
            this.#subagents.delete(id);
        } else {
            this.#subagents.set(id, { agents: { ...agents }, reporting: reportingOf(doc) });
        }
    }

    /**
     * Every subagent, by the session it works in (its parent's, or the session its parent's chain started from), as the
     * subagents board shows it: the subagents bar's view, with the session and the call it waits on, if any.
     */
    #subagentsBySession(): Map<string, SubagentEntry[]> {
        const asks = new Map<ConversationId, ApprovalRequest>();

        for (const approval of this.approvals.all()) {
            if (!asks.has(approval.conversationId)) {
                asks.set(approval.conversationId, approval);
            }
        }

        const sessions = new Map<string, SubagentEntry[]>();
        const limited = new Map(
            this.limits.waits().map((wait) => [wait.conversationId, wait.view.until]),
        );

        for (const [parent, { agents, reporting }] of this.#subagents) {
            const session = String(this.rootOf(parent));

            if (this.#sessions[session] === undefined) {
                continue;
            }

            const list = sessions.get(session) ?? [];

            for (const [name, record] of Object.entries(agents)) {
                const ask = asks.get(record.conversationId);

                list.push({
                    id: Number(session),
                    ...subagentView(
                        name,
                        record,
                        this.#busy.has(record.conversationId),
                        reporting.has(name),
                        limited.get(Number(record.conversationId)),
                        this.subagentModel(record.conversationId),
                    ),
                    ...(ask === undefined
                        ? {}
                        : {
                              waiting: true,
                              approval: { tool: ask.tool, subject: ask.subject.slice(0, 200) },
                          }),
                });
            }

            sessions.set(session, list);
        }

        return sessions;
    }

    /**
     * Every subagent in the sessions this person can see, for the subagents board, but a session's oldest finished ones
     * past `BOARD_FINISHED`. Archived sessions are left out, unless one of their subagents works or waits there.
     */
    subagents(user?: User): SubagentEntry[] {
        const all: SubagentEntry[] = [];

        for (const [id, list] of this.#subagentsBySession()) {
            if (user?.sessions !== undefined && !user.sessions.includes(id)) {
                continue;
            }

            if (this.#sessions[id]?.archived === true && !list.some((entry) => entry.busy)) {
                continue;
            }

            all.push(...forBoard(list));
        }

        return all;
    }

    /**
     * A tab opened or closed the subagents board: while open, it gets every subagent with each session list. A request
     * numbered `seq` below one already taken arrived late, and is dropped.
     */
    setBoard(user: User, connection: string, on: boolean, seq?: number): void {
        for (const client of this.#clients) {
            if (client.user.id !== user.id || client.connection !== connection) {
                continue;
            }

            if (seq !== undefined) {
                if (seq <= (client.boardSeq ?? -Infinity)) {
                    continue;
                }

                client.boardSeq = seq;
            }

            client.board = on;
            client.boardSent = undefined;

            if (on) {
                this.#sendBoard(client, this.subagents(client.user));
            }
        }
    }

    /** Send a tab's board its subagents, unless they are what it last got. */
    #sendBoard(client: Client, entries: SubagentEntry[]): void {
        const json = JSON.stringify(entries);

        if (json !== client.boardSent) {
            client.boardSent = json;
            client.send("subagents", entries);
        }
    }

    /** A conversation's shared view, opened when no tab has it open. Hand it to `releaseRoom` when done with it. */
    async room(id: ConversationId): Promise<Room> {
        let pending = this.#rooms.get(id);

        if (pending === undefined) {
            pending = (async () => {
                const conversation = await this.harness.conversation(id, context);

                if (conversation === undefined) {
                    throw new HttpError(404, `Conversation ${String(id)} does not exist`);
                }

                const room = new Room(this, id);

                await room.open(conversation);

                return room;
            })();
            this.#rooms.set(id, pending);
            pending.catch(() => this.#rooms.delete(id));
        }

        return pending;
    }

    /** A conversation's shared view if it is open now; undefined otherwise, without opening it. */
    openRoom(id: ConversationId): Promise<Room> | undefined {
        return this.#rooms.get(id);
    }

    /** Close a room shortly after its last tab (or peek tile) left, unless one comes back first. */
    releaseRoom(room: Room): void {
        if (room.clients.size === 0 && room.peekers.size === 0) {
            room.closeLater(() => this.#rooms.delete(room.id));
        }
    }

    /** All signed-in models, with Pi's enabledModels scope marked for the picker. */
    async modelList() {
        // Pi settings are read from JSON; the SDK expects an array of strings.
        const configured = this.settings.getEnabledModels();
        const patterns = Array.isArray(configured)
            ? configured.filter((pattern): pattern is string => typeof pattern === "string")
            : [];
        // The scope asks Pi which models are available, which reads its sign-ins: one that cannot be read leaves the
        // scope out, as in a picker without one, rather than failing `hello` and with it every tab.
        const { scopedModels } =
            patterns.length > 0
                ? await resolveModelScopeWithDiagnostics(patterns, this.models).catch(() => ({
                      scopedModels: [],
                  }))
                : { scopedModels: [] };

        return modelList(this.models, this.signInNeeded, scopedModels);
    }

    async hello(user: User) {
        return {
            user: helloUser(user),
            users: this.people(user),
            models: await this.modelList(),
            guard: await this.guardStatus(),
            server: {
                pocketVersion: pocketVersion(),
                supervised: this.supervised,
                startedAt: this.startedAt,
                home: homedir(),
                defaultCwd: this.defaultCwd,
                extensions: this.loader.extensionNames(),
                // The shortest repeat, so the Schedules sheet's editor keeps Save off for one the server refuses.
                scheduleRepeatMinutes: this.schedules.limits.repeatMinutes,
                // The browser modules this person's tabs load (`extension-ui.js`), each with the tools its module
                // installs: the only ones whose calls it may describe (`pocket.toolCall`).
                ui: this.#browserModules(user),
                // The commands this person may run: viewers none, guests the ones for conversations.
                extensionCommands: this.webs
                    .commands()
                    .filter(
                        (command) =>
                            user.role === "owner" ||
                            (user.role === "guest" && command.scope === "conversation"),
                    ),
                // Tells the web app this server has people chat and typing indicators.
                chat: true,
                // Manual refresh reloads shared model configuration and catalogs; only the owner may start it.
                refreshModels: user.role === "owner",
                // Tells the web app this server sends peek tiles (`POST /api/peeks`, `peek` events).
                peeks: true,
                // Tells the web app it may show another session on the connection it has (`POST /api/switch`).
                switches: true,
                // Sessions tabs keep are good for servers of this build (`have`).
                build: this.build,
                // Whether a browser may keep sessions on the device (IndexedDB), for every tab and across reloads:
                // `PI_POCKET_SESSION_CACHE=off` keeps them in each tab's memory only, and has browsers drop what they
                // kept on the device.
                deviceCache: process.env.PI_POCKET_SESSION_CACHE !== "off",
                // This server's clock: peek tiles compare the browser's looks with when runs ended here.
                now: Date.now(),
                // Collaboration features: 2 adds roles, take turns, reactions, pins, notes, mentions, and push.
                collab: 2,
                reactions: REACTIONS,
                approvalRule: this.config.approvalRule,
                // The model and thinking level new sessions start with, or null for the last one picked.
                defaultModel: this.config.defaultModel ?? null,
                // The theme and colors of browsers that have not chosen their own, or null for the app's own.
                themeDefault: this.config.themeDefault ?? null,
                // The models Pi may start subagents on: the owner's to see and change.
                ...(user.role === "owner"
                    ? {
                          subagentModels: [...this.config.subagentModels],
                          classifierModel: this.config.classifierModel ?? null,
                          localClassifier: this.localClassifier.status(),
                      }
                    : {}),
                // This person may have a PiP, the assistant over every screen (`pip.ts`).
                pip: this.pip.available(user),
                // Tokens of context above which PiP compacts itself once idle; 0: only as sessions do.
                pipCompactAt: this.pipCompaction.compactAt,
                // The most hours a run waits for a provider's limit to clear; 0: it does not wait (`limit-gate.ts`).
                limitWaitHours: this.config.limitWaitHours,
                // What Menu → Restart server does, and a restart that waits now: the owner's (`restart.ts`).
                ...(user.role === "owner"
                    ? {
                          restart: this.config.restart,
                          restartDeadlineMinutes: this.config.restartDeadlineMinutes,
                          restartPending: this.restarts.pending() ?? null,
                      }
                    : {}),
            },
            // Read after the guard's wait, so a connecting device does not replace a live update with an older list.
            folderFavorites: await this.folderFavorites.list(user),
            // Every theme folder, for Appearance and for the look this tab uses (`theme.js`).
            themes: this.themes.list(user.role === "owner"),
        };
    }

    #browserModules(user: User) {
        const tools = new Map(
            this.loader
                .list()
                .map((each) => [
                    each.file.replace(/\.ts$/, ""),
                    each.extensions.flatMap((extension) => extension.tools),
                ]),
        );

        return this.webs
            .clients(user)
            .map((each) => ({ ...each, tools: tools.get(each.module) ?? [] }));
    }

    /** A tab's hello: what everyone gets, and the id of its own connection, which its peek lists name. */
    #helloFor(client: Client, hello: Awaited<ReturnType<PocketApp["hello"]>>) {
        return { ...hello, connection: client.connection };
    }

    #scheduleSessions(): void {
        if (this.#sessionsTimer !== undefined) {
            return;
        }

        this.#sessionsTimer = setTimeout(() => {
            this.#sessionsTimer = undefined;
            const all = this.sessions();
            const allJson = JSON.stringify(all);
            let board: SubagentEntry[] | undefined;

            for (const client of this.#clients) {
                const scope = client.user.sessions;

                if (scope === undefined) {
                    this.#sendSessions(client, all, allJson);
                } else {
                    // Scoped lists need their own metadata projection, not just a filter over the global list.
                    this.#sendSessions(client, this.sessions(client.user));
                }

                this.#sendPip(client);

                if (client.board === true) {
                    board ??= this.subagents();
                    this.#sendBoard(
                        client,
                        scope === undefined
                            ? board
                            : board.filter((entry) => scope.includes(String(entry.id))),
                    );
                }
            }
        }, 400);
    }

    /** Send a tab its session list, unless it is what the tab last got: the list is large, and changes come often. */
    #sendSessions(
        client: Client,
        sessions: ReturnType<PocketApp["sessions"]>,
        json = JSON.stringify(sessions),
    ): void {
        if (json !== client.sessionsSent) {
            client.sessionsSent = json;
            client.send("sessions", sessions);
        }
    }

    #oldestAsks(): Map<string, SessionAsk> {
        const asks = new Map<string, SessionAsk>();

        for (const request of this.approvals.all()) {
            const session = String(this.rootOf(request.conversationId));
            const kept = asks.get(session);

            if (kept !== undefined && kept.at <= request.createdAt) {
                kept.count++;

                continue;
            }

            asks.set(session, {
                id: request.id,
                conversationId: Number(request.conversationId),
                tool: request.tool,
                subject: request.subject.slice(0, ASK_SUBJECT),
                reason: request.reason.slice(0, ASK_REASON),
                ...(request.requestedBy === undefined ? {} : { requestedBy: request.requestedBy }),
                ...(request.form === undefined ? {} : { form: true as const }),
                at: request.createdAt,
                count: (kept?.count ?? 0) + 1,
            });
        }

        return asks;
    }

    /** The session list, with who is in each session and its newest chat message. Scoped people see only theirs. */
    sessions(user?: User) {
        const waiting = new Set(
            this.approvals.all().map((approval) => String(this.rootOf(approval.conversationId))),
        );
        const people = new Map<string, Map<string, string>>();
        const subagents = this.#subagentsBySession();
        const asks = this.#oldestAsks();
        // The sessions in a wait for a provider's limit, their subagents' included: when the next request goes out.
        const limited = new Map<string, number>();

        for (const wait of this.limits.waits()) {
            const session = String(this.rootOf(wait.conversationId as unknown as ConversationId));

            limited.set(session, Math.min(limited.get(session) ?? Infinity, wait.view.until));
        }

        for (const client of this.#clients) {
            if (client.conversationId === undefined) {
                continue;
            }

            const key = String(client.conversationId);
            const here = people.get(key) ?? new Map<string, string>();

            here.set(client.user.id, client.user.name);
            people.set(key, here);
        }

        return Object.entries(this.#sessions)
            .filter(
                ([id, meta]) =>
                    // PiP is not a session people pick: it shows in its own panel (`pip.ts`).
                    meta.pip === undefined &&
                    (user?.sessions === undefined || user.sessions.includes(id)),
            )
            .map(([id, meta]) => {
                const model = this.#agents.get(Number(id) as unknown as ConversationId)?.model;
                const busy = this.#busy.has(Number(id) as unknown as ConversationId);
                const here = [...(people.get(id) ?? new Map<string, string>())].map(
                    ([userId, name]) => ({ id: userId, name }),
                );
                const chat = this.#lastChat.get(id);
                const endedAt = this.#endedAt.get(Number(id) as unknown as ConversationId);
                const counts = countSubagents(subagents.get(id) ?? []);
                const background = this.#background.get(Number(id) as unknown as ConversationId);
                const failure = this.#failed.get(Number(id) as unknown as ConversationId);
                const failedAgents = failedSubagents(subagents.get(id) ?? []);
                const ask = asks.get(id);
                // Which of Pi's sessions it continues is the owner's to know (the Pi sessions sheet), not the list's.
                const { fromPi: _fromPi, linkedFrom, ...shown } = meta;
                // Linking does not share the origin: do not leak its id to someone who only sees the new chat.
                const origin =
                    linkedFrom === undefined ? undefined : this.#sessions[String(linkedFrom.id)];
                const visibleOrigin =
                    origin !== undefined &&
                    origin.pip === undefined &&
                    (user === undefined ||
                        this.canSee(user, linkedFrom!.id as unknown as ConversationId));

                const linkage: { linkedFrom?: SessionMeta["linkedFrom"]; linkedOrigin?: true } =
                    linkedFrom === undefined
                        ? {}
                        : visibleOrigin
                          ? { linkedFrom }
                          : { linkedOrigin: true };

                return {
                    id: Number(id),
                    ...shown,
                    ...linkage,
                    busy,
                    waiting: waiting.has(id),
                    ...(limited.has(id) ? { limited: limited.get(id)! } : {}),
                    ...(endedAt === undefined ? {} : { endedAt }),
                    ...(failure === undefined ? {} : { failed: true, failure }),
                    ...(failedAgents.length === 0 ? {} : { failedAgents }),
                    ...(ask === undefined ? {} : { approval: ask }),
                    ...(model === undefined ? {} : { model: model.modelId }),
                    ...(here.length === 0 ? {} : { people: here }),
                    ...(chat === undefined ? {} : { chatAt: chat.at, chatBy: chat.userId }),
                    ...(counts === undefined ? {} : { subagents: counts }),
                    ...(background === undefined ? {} : { background }),
                };
            })
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    /**
     * The model a subagent runs on, for its row in the subagents bar and on the board, and whether it is another model
     * than its parent's; none before its agent is known.
     */
    subagentModel(id: ConversationId): SubagentModel | undefined {
        const agent = this.#agents.get(id);
        const ref = agent?.model;

        if (ref === undefined) {
            return undefined;
        }

        const parent = this.#parents.get(id);
        const theirs = parent === undefined ? undefined : this.#agents.get(parent)?.model;

        return {
            name: this.models.getModel(ref.provider, ref.modelId)?.name ?? ref.modelId,
            ...(agent?.thinkingLevel === undefined ? {} : { thinking: agent.thinkingLevel }),
            ...(theirs !== undefined &&
            (theirs.provider !== ref.provider || theirs.modelId !== ref.modelId)
                ? { other: true as const }
                : {}),
        };
    }

    isBusy(id: ConversationId): boolean {
        return this.#busy.has(id);
    }

    /**
     * Why the session's last run failed, while it is idle after it: also a failure that left no failed answer, such as
     * a compaction that could not be written. Undefined once a run starts again.
     */
    runFailure(id: ConversationId): string | undefined {
        return this.#busy.has(id) ? undefined : this.#failed.get(id);
    }

    async classifyRunOutcome(id: ConversationId, answerId: number, answer: string) {
        const service = this.webs.serviceOf("run-outcomes") as RunOutcomes | undefined;

        if (service === undefined) {
            return undefined;
        }

        try {
            return await service.label(
                `${String(id)}:${answerId}`,
                this.hidden.replace(answer, id),
            );
        } catch {
            return undefined;
        }
    }

    /** The conversations with a run going. */
    busyConversations(): ConversationId[] {
        return [...this.#busy.keys()];
    }

    /** Whether a fork parent has a catalogue entry or a removal record. A missing link cannot grant file access. */
    knownForkParent(id: ConversationId): boolean {
        return this.#sessions[String(id)] !== undefined || this.#removedForks.has(String(id));
    }

    /** The session this one was forked from: also for a session removed from the app, whose forks still read it. */
    forkedFrom(id: ConversationId): SessionMeta["forkedFrom"] {
        return this.#sessions[String(id)]?.forkedFrom ?? this.#removedForks.get(String(id));
    }

    #noteRemoved(items: Record<string, RemovedSession> | undefined): void {
        this.#removed = new Map();
        this.#removedForks = new Map();

        for (const [key, record] of Object.entries(items ?? {})) {
            this.#removed.set(key, record.folders?.background?.[key]);

            for (const each of record.conversations) {
                this.#removed.set(String(each), record.folders?.background?.[String(each)]);
            }

            this.#removedForks.set(key, record.forkedFrom);
        }
    }

    /** Removed conversations never create log folders. A missing catalogue entry grants no access before recovery. */
    backgroundFolder(id: ConversationId, create = false): string | undefined {
        const name = String(id);

        if (this.#removed.has(name)) {
            return create
                ? undefined
                : this.managedStorage.verifiedFolder("background", name, this.#removed.get(name));
        }

        const meta = this.sessionMeta(id);

        return meta !== undefined && meta.pip === undefined
            ? this.managedStorage.folder("background", name, create)
            : undefined;
    }

    /** Internal read-only SQLite handle shared with `SqliteStorage` (for `SessionCleanup` size & disk-space queries). */
    sqliteDatabase(): { db: NodeSqliteDatabase; path: string } | undefined {
        return this.#db !== undefined && this.#dbPath !== undefined
            ? { db: this.#db, path: this.#dbPath }
            : undefined;
    }

    /** The catalogue entry of a session; undefined for subagents and other conversations. */
    sessionMeta(id: ConversationId): SessionMeta | undefined {
        return this.#sessions[String(id)];
    }

    /** Every session's catalogue entry, PiP's included, by id. */
    sessionCatalogue(): Readonly<Record<string, SessionMeta>> {
        return this.#sessions;
    }

    /** When a session's last run ended, since this server started. */
    endedAt(id: ConversationId): number | undefined {
        return this.#endedAt.get(id);
    }

    /**
     * The failure line a session should show after a restart. A run still going clears a line a crash left behind. An
     * idle session takes the line of its run's newest settled input, which the run's own commit stored, and writes a line
     * that disagrees back. Undefined when there is nothing to show.
     */
    async #failureOf(
        storage: Storage,
        id: ConversationId,
        live: { run?: unknown } | null | undefined,
    ): Promise<string | undefined> {
        const stored = (await this.harness.snapshot(RunFailureDoc, id, context))?.text;

        if (live?.run !== undefined) {
            if (stored !== undefined) {
                this.#storeRunFailure(id, undefined);
            }

            return undefined;
        }

        // The newest settled input is the last run's: submission ids grow with each commit. Notes and other writes
        // after it are skipped. A run that gave up leaves every one of its inputs unanswered, so that input still says so.
        let record: SubmissionRecord | undefined;
        let cursor: Cursor | undefined;

        do {
            const page = await storage.scanSubmissions(
                { conversationId: id, order: "descending" },
                64,
                cursor,
                context,
            );

            // A queued input, or one withdrawn from the queue, never joined a run. One a run gave up on may have no entry.
            record = page.items.find(
                (each) =>
                    each.type === "input" &&
                    (each.entry !== undefined ||
                        (each.status === "unanswered" && FAILED_RUN.has(each.reason))),
            );
            cursor = record === undefined ? page.next : undefined;
        } while (cursor !== undefined);

        const text =
            record?.status === "unanswered"
                ? failureText(record.status, record.reason, record.detail)
                : undefined;

        if (text !== stored) {
            this.#storeRunFailure(id, text);
        }

        return text;
    }

    /** Keep or clear a session's failure line, so the next process still knows. A listener may not commit. */
    #storeRunFailure(id: ConversationId, text: string | undefined): void {
        if (this.#sessions[String(id)] === undefined) {
            return;
        }

        setImmediate(() => {
            this.harness
                .commit(async (tx) => {
                    const record = await tx.doc(RunFailureDoc, id);

                    if (text === undefined) {
                        delete record.text;
                    } else {
                        record.text = text;
                    }
                }, context)
                .catch((error: unknown) => this.log(`run failure not stored: ${describe(error)}`));
        });
    }

    async conversationTitle(id: ConversationId): Promise<string> {
        const meta = this.#sessions[String(id)];

        if (meta !== undefined) {
            return meta.title ?? "New session";
        }

        return `Conversation ${String(id)}`;
    }

    conversationInfo(room: Room) {
        const meta = this.#sessions[String(room.id)];
        const agent = (room.value?.docs["pi.agent"] ?? {}) as AgentState;
        const forkedFrom = meta?.forkedFrom;
        const root = this.rootOf(room.id);
        const subagent = meta === undefined && room.parent !== undefined;
        // A subagent shows what it cost itself: the session's spend and limit are on the session.
        const budget = subagent ? undefined : this.#sessions[String(root)]?.budget;

        return {
            id: room.id,
            kind:
                meta === undefined
                    ? room.parent === undefined
                        ? "conversation"
                        : "subagent"
                    : "session",
            title:
                meta?.title ??
                room.subagentName ??
                (meta === undefined ? `Conversation ${String(room.id)}` : "New session"),
            cwd: agent.cwd ?? meta?.cwd ?? this.defaultCwd,
            archived: meta?.archived === true,
            // PiP's own conversation, opened as a page: some session things (a PR to watch) are not for it.
            ...(meta?.pip === undefined ? {} : { pip: true }),
            ...(room.parent === undefined ? {} : { parent: room.parent }),
            ...(room.subagentName === undefined ? {} : { subagentName: room.subagentName }),
            // Each browser finds the source's title in its own session list, so only people who can open it get a link.
            ...(forkedFrom === undefined ? {} : { forkedFrom }),
            // The session's spend with its subagents', and its limit, with what counts against it.
            spend: {
                spent: subagent
                    ? this.spend.conversationSpent(room.id)
                    : budget === undefined
                      ? this.spend.sessionSpent(root)
                      : this.spend.budgetSpent(root),
                ...(budget === undefined ? {} : { budget }),
            },
            ...(meta?.worktree === undefined
                ? {}
                : { worktree: { branch: meta.worktree.branch, source: meta.worktree.source } }),
            // Whether a fork could get a worktree of its own.
            ...(meta === undefined
                ? {}
                : { inRepository: this.workspace.inRepository(agent.cwd ?? meta.cwd) }),
        };
    }

    /** What a conversation runs with: its model, thinking level, folder, and instructions. */
    async agentState(id: ConversationId): Promise<AgentState | undefined> {
        return (
            this.#agents.get(id) ??
            ((await this.harness.snapshot(AgentDoc, id, context)) as AgentState | undefined)
        );
    }

    /** A conversation's handle; 404 when it does not exist. */
    async conversation(id: ConversationId): Promise<Conversation> {
        const conversation = await this.harness.conversation(id, context);

        if (conversation === undefined) {
            throw new HttpError(404, `Conversation ${String(id)} does not exist`);
        }

        return conversation;
    }

    /**
     * Why this person may not allow a call, or undefined when they may. With the "others" rule, a guest cannot allow a
     * call their own message led to; the owner always can. Denying is open to anyone who can steer.
     */
    cannotAllow(user: User, request: ApprovalRequest): string | undefined {
        if (user.role === "viewer") {
            return "You can view this session but not steer Pi.";
        }

        if (request.requestedBy === undefined) {
            return "Nobody is known to have asked for this call. It can only be declined.";
        }

        if (this.steeringUser(request.conversationId, request.requestedBy) === undefined) {
            return "The person who requested this call can no longer steer here.";
        }

        // An ask is personal. Anyone who can steer can decline it.
        if (request.form !== undefined) {
            return request.requestedBy === user.id
                ? undefined
                : "Only the person Pi works for here can answer this.";
        }

        if (this.config.approvalRule !== "others" || user.role === "owner") {
            return undefined;
        }

        return request.requestedBy === user.id
            ? "Someone else has to allow a call that your message led to."
            : undefined;
    }

    async answerApproval(
        id: string,
        allow: boolean,
        user: User,
        values?: unknown,
    ): Promise<boolean> {
        const current = this.config.userById(user.id);

        if (current === undefined) {
            return false;
        }

        this.requireSteer(current);
        const request = this.approvals.all().find((each) => each.id === id);

        if (request === undefined || !this.canSee(current, request.conversationId)) {
            return false;
        }

        const refused = allow ? this.cannotAllow(current, request) : undefined;

        if (refused !== undefined) {
            throw new HttpError(403, refused);
        }

        let given: Record<string, string> | undefined;

        // An ask's answer is what was typed, each field filled in: a plain Allow (from a notification, say) is not one.
        if (allow && request.form !== undefined) {
            try {
                given = checkValues(request.form.fields, values);
            } catch (error) {
                throw new HttpError(400, describe(error));
            }
        }

        if (
            !this.approvals.answer(id, {
                allow,
                by: user.name,
                ...(given === undefined ? {} : { values: given }),
            })
        ) {
            return false;
        }

        const conversationId = request.conversationId;

        if (request.callId !== undefined) {
            const callId = request.callId;

            await this.harness
                .commit(async (tx) => {
                    (await tx.doc(DecisionsDoc, conversationId)).calls[callId] = {
                        allow,
                        by: user.name,
                        userId: user.id,
                        at: Date.now(),
                        ...(request.form === undefined ? {} : { ask: true as const }),
                    };
                }, context)
                .catch((error: unknown) => this.#log(`decision not recorded: ${describe(error)}`));
        }

        const form = request.form;
        const what =
            form === undefined
                ? `${allow ? "allowed" : "denied"} the ${request.tool} call: ${request.subject}`
                : `${allow ? "answered" : "declined"}: ${form.fields.some((field) => field.choices) ? request.reason : request.subject}`;

        await this.collab.activity(conversationId, user, snippet(what, 160));

        return true;
    }

    /** Abort only the captured task: a later authorized run in the same session must not be stopped. */
    async #cancelRevoked(
        conversations: Iterable<ConversationId>,
        personId?: string,
    ): Promise<void> {
        const queues = this.commands.pruneQueued(conversations, personId);
        const stops = this.attribution
            .revokedRuns(this.#busy, personId)
            .map((task) => this.harness.abortTask(task, context));

        await Promise.all([queues, this.surfacePending.cancelRevoked(personId), ...stops]);
    }

    #accessChanged(personId: string): Promise<void> {
        const denied = [...this.#agents.keys()].filter(
            (id) => this.steeringUser(id, personId) === undefined,
        );
        const cleanup = this.#cancelRevoked(denied, personId);

        void cleanup.catch((error: unknown) =>
            this.log(`Cannot cancel work after an access change: ${describe(error)}`),
        );

        return cleanup;
    }

    /** The owner changes what someone may do: their role, or which session they may open. */
    setAccess(
        owner: User,
        userId: string,
        patch: { role?: unknown; sessions?: unknown },
    ): Promise<void> {
        if (owner.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const target = this.config.userById(userId);

        if (target === undefined) {
            throw new HttpError(404, "No such person");
        }

        if (target.role === "owner") {
            throw new HttpError(400, "The owner can do everything");
        }

        const change: { role?: "guest" | "viewer"; sessions?: string[] | undefined } = {};

        if (patch.role !== undefined) {
            if (patch.role !== "guest" && patch.role !== "viewer") {
                throw new HttpError(400, "role must be guest or viewer");
            }

            change.role = patch.role;
        }

        if (patch.sessions !== undefined) {
            if (patch.sessions === null) {
                change.sessions = undefined;
            } else if (
                Array.isArray(patch.sessions) &&
                patch.sessions.every((each) => this.#sessions[String(each)] !== undefined)
            ) {
                change.sessions = patch.sessions.map(String);
            } else {
                throw new HttpError(400, "sessions must be null or a list of session ids");
            }
        }

        this.config.updateUser(userId, change);
        const cleanup = this.#accessChanged(userId);
        const updated = this.config.userById(userId);

        for (const client of [...this.#clients]) {
            if (client.user.id !== userId || updated === undefined) {
                continue;
            }

            if (
                client.conversationId !== undefined &&
                !this.canSee(updated, client.conversationId)
            ) {
                this.#evict(client, "This session is no longer shared with you.");
            }

            for (const id of client.peeks ?? []) {
                if (!this.canSee(updated, id)) {
                    client.peeks?.delete(id);
                    this.#unpeek(client, id);
                }
            }
        }

        void this.#refreshUser(userId);
        this.#peopleChanged();

        return cleanup;
    }

    removeUser(owner: User, userId: string): Promise<void> {
        if (owner.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (this.config.userById(userId)?.role === "owner") {
            throw new HttpError(400, "The owner cannot be removed");
        }

        return this.#forget(userId);
    }

    /**
     * How other devices reach this server, from the launcher. People who signed in through another Cloudflare quick
     * tunnel can never sign in again (its address is gone, and their cookie works only there), so they are removed.
     */
    setReach(access: AccessInfo | undefined): void {
        this.access = access;
        let current: string | undefined;

        try {
            current = access?.url === undefined ? undefined : new URL(access.url).host;
        } catch {}

        for (const user of [...this.config.users]) {
            if (user.role !== "owner" && user.tunnel !== undefined && user.tunnel !== current) {
                this.#forget(user.id);
            }
        }
    }

    #forget(userId: string): Promise<void> {
        this.config.removeUser(userId);
        const cleanup = this.#accessChanged(userId);

        removeAvatar(this.dataDir, userId);
        this.pushStore?.removeUser(userId);

        // Their open tabs end now; reconnecting fails, so they land on the sign-in screen.
        for (const client of [...this.#clients]) {
            if (client.user.id !== userId) {
                continue;
            }

            client.send("closing", {});
            this.detach(client);
            client.close?.();
        }

        this.#peopleChanged();

        return cleanup;
    }

    /** Take a tab out of a conversation it may no longer see; it keeps app-wide events. */
    #evict(client: Client, message: string): void {
        const id = client.conversationId;

        if (id === undefined) {
            return;
        }

        client.conversationId = undefined;
        client.send("missing", { conversationId: id, message });
        this.#leaveRoom(client, id);
    }

    /** Someone's rights changed: their tabs get a fresh hello and session list. */
    async #refreshUser(userId: string): Promise<void> {
        const user = this.config.userById(userId);

        if (user === undefined) {
            return;
        }

        for (const client of this.#clients) {
            if (client.user.id !== userId) {
                continue;
            }

            client.send("hello", this.#helloFor(client, await this.hello(user)));
            this.#sendSessions(client, this.sessions(user));

            // An open board too: it must not keep subagents of sessions no longer shared.
            if (client.board === true) {
                client.boardSent = undefined;
                this.#sendBoard(client, this.subagents(user));
            }
        }
    }

    /**
     * Every artifact in the sessions this person can see, for the artifacts overview: one entry for each, with its
     * current (latest) version and how many versions it has. Archived sessions are left out. Newest first.
     */
    async artifactOverview(user: User): Promise<ArtifactOverviewEntry[]> {
        const one = async (
            session: string,
            meta: SessionMeta,
        ): Promise<ArtifactOverviewEntry[]> => {
            const id = Number(session) as unknown as ConversationId;

            // A PiP is its owner's assistant, and kept out of the session list.
            if (meta.archived === true || meta.pip !== undefined || !this.canSee(user, id)) {
                return [];
            }

            try {
                const index = await this.harness.snapshot(ArtifactsDoc, id, context);
                const entries: ArtifactOverviewEntry[] = [];

                for (const [artifact, item] of Object.entries(index?.items ?? {})) {
                    const current = item.versions.at(-1);

                    if (current === undefined) {
                        continue;
                    }

                    entries.push({
                        session: Number(session),
                        sessionTitle: meta.title ?? "",
                        id: artifact,
                        title: item.title,
                        type: item.type,
                        ...(item.kind === undefined ? {} : { kind: item.kind }),
                        ...(item.group === undefined ? {} : { group: item.group }),
                        current: current.version,
                        versions: item.versions.length,
                        size: current.size,
                        updatedAt: current.createdAt,
                    });
                }

                return entries;
            } catch (error) {
                // One session's broken artifacts must not hide the others'.
                console.error(`Artifacts of session ${session} could not be read:`, error);

                return [];
            }
        };

        const sessions = Object.entries(this.#sessions);
        const found: ArtifactOverviewEntry[] = [];

        // A few sessions at a time: a person with many sessions does not make the server read all of them at once.
        for (let from = 0; from < sessions.length; from += OVERVIEW_BATCH) {
            const batch = sessions.slice(from, from + OVERVIEW_BATCH);

            found.push(...(await Promise.all(batch.map(([id, meta]) => one(id, meta)))).flat());
        }

        // The person as they are now: a share removed while this ran takes its entries out.
        const now = this.config.userById(user.id);

        return found
            .filter(
                (entry) =>
                    now !== undefined &&
                    this.canSee(now, entry.session as unknown as ConversationId),
            )
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    async artifactBody(id: ConversationId, artifact: string, version?: number) {
        const index = await this.harness.snapshot(ArtifactsDoc, id, context);
        // Its own entries only: `__proto__` and the like name no artifact.
        const meta =
            index !== undefined && Object.hasOwn(index.items, artifact)
                ? (index.items[artifact] as ArtifactMeta)
                : undefined;

        if (meta === undefined) {
            throw new HttpError(404, "No such artifact");
        }

        const chosen =
            version === undefined
                ? meta.versions.at(-1)
                : meta.versions.find((each) => each.version === version);

        if (chosen === undefined) {
            throw new HttpError(404, "No such version");
        }

        const body = await this.harness.snapshot(
            ArtifactBodyDoc,
            id,
            `${artifact}@${chosen.version}`,
            context,
        );

        if (body === undefined) {
            throw new HttpError(404, "Artifact content is missing");
        }

        return { meta, version: chosen.version, content: body.content };
    }

    /** One manifest asset. Missing names must not load the rest of a potentially large bundle. */
    async artifactAsset(id: ConversationId, artifact: string, version: number, name: string) {
        const found = await this.artifactBody(id, artifact, version);
        const manifest = found.meta.versions.find((each) => each.version === found.version)!.assets;
        const asset =
            manifest !== undefined && Object.hasOwn(manifest, name) ? manifest[name] : undefined;

        if (asset === undefined) {
            throw new HttpError(404, "No such asset");
        }

        const stored = await this.harness.snapshot(ArtifactAssetDoc, asset.hash, context);

        if (stored === undefined) {
            throw new HttpError(404, "Artifact asset is missing");
        }

        return {
            name,
            type: asset.type,
            bytes: Buffer.from(stored.base64, "base64"),
            title: found.meta.title,
        };
    }

    /** A complete bundle for rendering and export. Callers must check conversation access first. */
    async artifactBundle(id: ConversationId, artifact: string, version?: number) {
        const found = await this.artifactBody(id, artifact, version);
        const manifest = found.meta.versions.find((each) => each.version === found.version)!.assets;
        const assets = await Promise.all(
            Object.entries(manifest ?? {}).map(async ([name, asset]) => {
                const stored = await this.harness.snapshot(ArtifactAssetDoc, asset.hash, context);

                if (stored === undefined) {
                    throw new HttpError(404, "Artifact asset is missing");
                }

                return { name, type: asset.type, bytes: Buffer.from(stored.base64, "base64") };
            }),
        );

        return { ...found, assets };
    }

    /** The folder a conversation works in. */
    cwdOf(id: ConversationId): string {
        return this.#agents.get(id)?.cwd ?? this.#sessions[String(id)]?.cwd ?? this.defaultCwd;
    }

    /** When Pi's settings were last read: Pi's CLI, or a person, can change them while Pi Pocket runs. */
    #settingsReadAt = Date.now();

    /**
     * What says where Pi's skills are, besides a session's folder: Pi's folder and settings, and the home folder. Pi's
     * settings are read again when the copy is older than `SETTINGS_STALE_MS`, in the background: a change (such as
     * `defaultProjectTrust`) counts from the request after.
     */
    #skillSources(): SkillSources {
        if (Date.now() - this.#settingsReadAt >= SETTINGS_STALE_MS) {
            this.#settingsReadAt = Date.now();
            this.settings.reload().catch(() => {
                // Unreadable now: the last good settings stay.
            });
        }

        let settingsPaths: string[] = [];
        let defaultProjectTrust: SkillSources["defaultProjectTrust"] = "ask";

        try {
            settingsPaths = this.settings.getSkillPaths();
            defaultProjectTrust = this.settings.getDefaultProjectTrust();
        } catch {
            // Unreadable settings: the default folders still count, and no project is trusted unasked.
        }

        return { agentDir: getAgentDir(), home: this.#home, settingsPaths, defaultProjectTrust };
    }

    /** Pi's skills for a session working in `cwd`, from the places Pi looks (`skills.ts`). */
    skills(cwd: string): Skill[] {
        if (this.workspaceScheme(cwd) !== undefined) {
            return [];
        }

        return loadSessionSkills(cwd, this.#skillSources());
    }

    /**
     * Whether Pi trusts the project a conversation works in, and the project skills that wait for it. The owner's: the
     * skills may be in folders above the session's, which someone invited to it cannot see.
     */
    projectTrust(id: ConversationId, user: User): ProjectTrust {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner decides which projects Pi trusts.");
        }

        const cwd = this.cwdOf(id);

        if (this.workspaceScheme(cwd) !== undefined) {
            throw new HttpError(400, "Project trust is not available for remote workspaces.");
        }

        return readProjectTrust(cwd, this.#skillSources());
    }

    /** The owner's answer to "trust this project?", saved where Pi's CLI keeps its own, as its `/trust` does. */
    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): ProjectTrust {
        // Before anything is saved: only the owner may read it, or answer.
        const now = this.projectTrust(id, user);

        if (now.unreadable) {
            throw new HttpError(
                409,
                "Pi's trust store (~/.pi/agent/trust.json) cannot be read, so no answer can be saved. Mend or delete it first.",
            );
        }

        if (choice === "trust-parent" && now.parent === undefined) {
            throw new HttpError(400, "This folder has no folder above it.");
        }

        saveProjectTrust(this.cwdOf(id), getAgentDir(), choice);

        return this.projectTrust(id, user);
    }

    /** Pi's skills in a conversation's folder, to run as `/skill:name`. */
    skillCommands(id: ConversationId): SkillCommand[] {
        try {
            return this.skills(this.cwdOf(id)).map((skill) => ({
                name: skill.name,
                description: skill.description,
                path: skill.filePath,
                baseDir: skill.baseDir,
            }));
        } catch {
            return [];
        }
    }

    /** Pi's prompt templates, as a conversation in its folder offers them. */
    promptTemplates(id: ConversationId): PromptTemplate[] {
        let paths: string[] = [];

        try {
            paths = this.settings.getPromptTemplatePaths();
        } catch {
            // Unreadable settings: the default folders still count.
        }

        const cwd = this.cwdOf(id);

        // A remote workspace has no project folder here: only Pi's own templates and whole paths.
        if (this.workspaceScheme(cwd) !== undefined) {
            return loadPromptTemplates(
                this.#home,
                getAgentDir(),
                paths.filter((path) => isAbsolute(expandHome(path.trim()))),
                { project: false },
            );
        }

        // A project told "Don't trust" offers none of its own, as its .pi/skills.
        return loadPromptTemplates(cwd, getAgentDir(), paths, {
            project: !projectDistrusted(cwd, this.#skillSources()),
        });
    }

    // ─── Extensions ─────────────────────────────────────────────────────────

    /** Whether Lancet Guard's module is on here; Pi's own setting may still turn the guard off. */
    guardOn(): boolean {
        return this.loader.enabled(GUARD_FILE);
    }

    /** Lancet Guard as it applies here: Pi's own setting, unless the guard extension is off in Pi Pocket. */
    async guardStatus(): Promise<GuardStatus> {
        const on = this.guardOn();
        const status = await this.guard.status({ verifyClassifier: on });

        if (on) {
            return status;
        }

        return {
            available: status.available,
            enabled: false,
            detail: "Lancet Guard is off in Pi Pocket: bash, background, write, and edit calls run unchecked here.",
            ...(status.model === undefined ? {} : { model: status.model }),
        };
    }

    /** The extension modules, as this person may see them: where the server keeps files is for the owner only. */
    async extensions(
        user: User,
    ): Promise<{ modules: ExtensionInfo[]; guard: GuardStatus; dropIns?: string }> {
        const owner = user.role === "owner";
        // A load error can name the server's folders too.
        // Modules' routes are the owner's to know: others see only whose tabs load a browser module.
        const modules = this.loader.list().map(({ path, error, web, ...module }) =>
            owner
                ? {
                      ...module,
                      ...(path === undefined ? {} : { path }),
                      ...(web === undefined ? {} : { web }),
                      ...(error === undefined ? {} : { error }),
                  }
                : {
                      ...module,
                      ...(web?.client === undefined || !mayUse(user, web.client)
                          ? {}
                          : { web: { routes: [], client: web.client } }),
                      ...(error === undefined ? {} : { error: "It failed to load." }),
                  },
        );

        // The guard row shows Pi's own setting, so the owner can tell "off here" from "off everywhere".
        return {
            modules,
            guard: await this.guard.status({ verifyClassifier: this.guardOn() }),
            ...(owner ? { dropIns: join(this.dataDir, "extensions") } : {}),
        };
    }

    /** Turn an extension module on or off for every session, now and after restarts. */
    async setExtensionEnabled(user: User, file: string, enabled: boolean): Promise<void> {
        const module = this.loader.list().find((each) => each.file === file);

        if (module === undefined) {
            throw new HttpError(404, `There is no extension module ${file}`);
        }

        if (module.required && !enabled) {
            throw new HttpError(400, `${module.title} is required and cannot be turned off`);
        }

        if (module.enabled === enabled) {
            return;
        }

        this.config.setExtensionEnabled(file, enabled);

        try {
            await this.loader.apply(file);
        } catch (error) {
            throw new HttpError(
                500,
                `${module.title} is on but failed to load: ${describe(error)}`,
            );
        } finally {
            // A module that came or went changes which of its stored values are secret.
            this.secrets.sync();
            await this.#refreshClients();
        }

        if (file === GUARD_FILE && enabled) {
            void this.guard.warm().catch(() => {});
        }

        if (file === BROWSER_FILE && !enabled) {
            await this.browsers.closeAll();
        }

        if (file === PIP_FILE && !enabled) {
            await this.pip.stopAll();
        }

        this.notice(
            enabled ? "info" : "warning",
            `${user.name} turned ${module.title} ${enabled ? "on" : "off"}.`,
        );
    }

    async reloadExtension(file: string): Promise<void> {
        const module = this.loader.list().find((each) => each.file === file);

        if (module === undefined) {
            throw new HttpError(404, `There is no extension module ${file}`);
        }

        if (!module.enabled) {
            throw new HttpError(409, `${module.title} is off`);
        }

        try {
            await this.loader.reload(file);
        } catch (error) {
            throw new HttpError(500, `${module.title} failed to load: ${describe(error)}`);
        } finally {
            await this.#refreshClients();
        }
    }

    /**
     * The owner starts the on-demand LANCET Guard setup (installing `specpi-lancet-guard` if missing and downloading
     * the pinned LANCET Nano model). Runs in the background; every tab hears each step in the guard's status.
     */
    async setupGuardModel(user: User): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const current = await this.guard.model();

        if (current === undefined || current.state === "unavailable") {
            throw new HttpError(400, current?.detail ?? "specpi-lancet-guard is not available");
        }

        if (current.state === "ready" || current.state === "downloading") {
            return;
        }

        const needsInstall = this.guard.directory === undefined;
        const refresh = () => void this.#refreshClients().catch(() => {});
        const run = this.guard.setupModel(refresh);

        this.notice(
            "info",
            needsInstall
                ? `${user.name} started setting up LANCET Guard.`
                : `${user.name} started the LANCET model download.`,
        );
        refresh();
        run.then(
            () => {
                this.notice("info", "LANCET Guard is installed and ready.");

                if (this.guardOn()) {
                    void this.guard.warm().catch(() => {});
                }
            },
            (error: unknown) =>
                this.notice("warning", `LANCET Guard setup failed: ${describe(error)}`),
        ).finally(refresh);
    }

    /** The owner changes who may allow risky calls. */
    async setApprovalRule(user: User, rule: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (rule !== "anyone" && rule !== "others") {
            throw new HttpError(400, "approvalRule must be anyone or others");
        }

        if (rule === this.config.approvalRule) {
            return;
        }

        this.config.approvalRule = rule;
        await this.#refreshClients();
        this.notice(
            "info",
            rule === "others"
                ? `${user.name} made approvals need someone other than who asked.`
                : `${user.name} let anyone who can steer allow risky calls.`,
        );
    }

    /**
     * The owner chooses how many hours a run waits for a provider's limit to clear, at most; 0 turns waiting off, and
     * runs that wait now go on at once.
     */
    async setLimitWaitHours(user: User, hours: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof hours !== "number" || !LIMIT_WAIT_CHOICES.includes(hours)) {
            throw new HttpError(
                400,
                `limitWaitHours must be one of ${LIMIT_WAIT_CHOICES.join(", ")}`,
            );
        }

        if (hours === this.config.limitWaitHours) {
            return;
        }

        this.config.limitWaitHours = hours;

        // Off: the runs that wait go on at once. Another time: each wait is cut to the new longest.
        if (hours === 0) {
            this.limits.releaseAll();
        } else {
            this.limits.reconsider();
        }

        await this.#refreshClients();
    }

    /**
     * A module's settings as `user` may see them: the owner, and whoever its browser module is for. A secret's value
     * never leaves the server: only whether it is set. 404 for anyone else, and for a module that is off or has none.
     */
    extensionSettings(user: User, module: string) {
        const fields = this.webs.settingsOf(module);
        const access = this.webs.clientAccess(module);

        if (
            fields === undefined ||
            (user.role !== "owner" && (access === undefined || !mayUse(user, access)))
        ) {
            throw new HttpError(404, "That module has no settings here.");
        }

        return shownSettings(fields, this.config.extensionSettings(module), false);
    }

    /** The owner changes a module's settings; the module hears it (`web.onSettings`). */
    setExtensionSettings(user: User, module: string, change: unknown) {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const fields = this.webs.settingsOf(module);

        if (fields === undefined) {
            throw new HttpError(404, "That module has no settings here.");
        }

        let next: Record<string, string | number | boolean>;

        try {
            next = changeSettings(fields, this.config.extensionSettings(module), change);
        } catch (error) {
            throw new HttpError(400, describe(error));
        }

        this.config.setExtensionSettings(module, next);
        // Hidden at once in every session: the new value, and the old one too.
        this.secrets.sync();
        this.webs.settingsChanged(module);

        return shownSettings(fields, next, false);
    }

    /** The owner chooses when PiP compacts itself: above so many tokens of context once idle, or (0) as sessions do. */
    async setPipCompactAt(user: User, tokens: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof tokens !== "number" || !PIP_COMPACT_CHOICES.includes(tokens)) {
            throw new HttpError(
                400,
                `pipCompactAt must be one of ${PIP_COMPACT_CHOICES.join(", ")}`,
            );
        }

        if (tokens === this.pipCompaction.compactAt) {
            return;
        }

        this.config.pipCompactAt = tokens;
        await this.#refreshClients();
    }

    /**
     * The theme and colors browsers start with until their person chooses (`config.themeDefault`): the owner's to set,
     * or `null` for the app's own. Everyone's tabs hear it in `hello`.
     */
    async setThemeDefault(user: User, choice: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner sets the default theme");
        }

        if (choice === null) {
            this.config.themeDefault = undefined;
        } else {
            const { look, colors } = (choice ?? {}) as { look?: unknown; colors?: unknown };

            if (
                typeof look !== "string" ||
                typeof colors !== "string" ||
                !THEME_ID.test(look) ||
                !THEME_ID.test(colors.replace(/@(dark|light)$/, ""))
            ) {
                throw new HttpError(
                    400,
                    "The default is { look, colors }: a theme's id and colors' id, or null",
                );
            }

            if (!this.themes.list().some((each) => each.id === look && each.usable)) {
                throw new HttpError(404, "No such theme");
            }

            // Colors that are not here (the desktop's, on a machine without Omarchy) would leave new browsers on none.
            if (!(await this.themes.hasColors(colors))) {
                throw new HttpError(404, "No such colors here");
            }

            this.config.themeDefault = { look, colors };
        }

        await this.#refreshClients();
    }

    /**
     * The owner's default after a theme went (removed in Appearance or the gallery, or its folder deleted): a theme that
     * is gone gives way to Pocket, and colors that went with it (its own) to the app's own (Pocket neutral); with both
     * gone, no default. Everyone's tabs hear it.
     */
    async #themeDefaultStillHere(): Promise<void> {
        const before = this.config.themeDefault;

        // When the owner's themes could not be read at the start, they are not gone: keep the default for the next start.
        if (before === undefined || this.themes.failure !== undefined) {
            return;
        }

        try {
            const lookGone =
                before.look !== BASE_THEME &&
                !this.themes.list().some((each) => each.id === before.look);
            // The desktop's colors and the app's own default never go.
            const colorsGone =
                before.colors !== "desktop" &&
                before.colors !== DEFAULT_COLORS &&
                !(await this.themes.hasColors(before.colors));

            if (!lookGone && !colorsGone) {
                return;
            }

            const look = lookGone ? BASE_THEME : before.look;
            const colors = colorsGone ? DEFAULT_COLORS : before.colors;

            this.config.themeDefault =
                look === BASE_THEME && colors === DEFAULT_COLORS ? undefined : { look, colors };
            await this.#refreshClients();
        } catch (error) {
            this.#log(`The default theme could not be checked: ${describe(error)}`);
        }
    }

    /**
     * The owner picks the model and thinking level new sessions start with: a signed-in model, its level kept to one it
     * has. Null leaves it to the last model picked, as before there was a choice.
     */
    async setDefaultModel(user: User, choice: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (choice === null) {
            if (this.config.defaultModel !== undefined) {
                this.config.defaultModel = undefined;
                await this.#refreshClients();
            }

            return;
        }

        const asked = (typeof choice === "object" ? choice : {}) as {
            provider?: unknown;
            modelId?: unknown;
            thinkingLevel?: unknown;
        };

        if (
            typeof asked.provider !== "string" ||
            typeof asked.modelId !== "string" ||
            (asked.thinkingLevel !== undefined && !isThinkingLevel(asked.thinkingLevel))
        ) {
            throw new HttpError(
                400,
                `defaultModel must be null, or { provider, modelId, thinkingLevel? } with thinkingLevel one of ${THINKING_LEVELS.join(", ")}`,
            );
        }

        const model = this.models
            .getAvailableSnapshot()
            .find((each) => each.provider === asked.provider && each.id === asked.modelId);

        if (model === undefined) {
            throw new HttpError(
                400,
                `Model ${asked.provider}/${asked.modelId} is not available: sign in to its provider first.`,
            );
        }

        const thinkingLevel = clampThinkingLevel(
            model,
            (asked.thinkingLevel ?? "off") as ModelThinkingLevel,
        );
        const before = this.config.defaultModel;

        if (
            before?.provider === model.provider &&
            before.modelId === model.id &&
            before.thinkingLevel === thinkingLevel
        ) {
            return;
        }

        this.config.defaultModel = { provider: model.provider, modelId: model.id, thinkingLevel };
        await this.#refreshClients();
    }

    /**
     * Whether a provider's sign-in expired and needs a person to sign in again: the model menu and a session's model chip
     * mark its models, and subagents on another model are refused them (`resolveModel`). A session's own run still tries.
     */
    readonly signInNeeded = (provider: string): boolean =>
        this.providers.needsSignIn(provider) !== undefined;

    /**
     * The owner picks the models Pi may start subagents on (`provider/modelId`, models Pi
     * knows). Empty, the default: none, and the subagent tool offers Pi no choice of model at all. The tool is rebuilt
     * to match, so its description and parameters say what Pi may do. This replaces the whole list; the Providers sheet
     * changes one model at a time (`allowSubagentModel`).
     */
    async setSubagentModels(user: User, models: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (
            !Array.isArray(models) ||
            models.length > MAX_SUBAGENT_MODELS ||
            models.some((each) => typeof each !== "string")
        ) {
            throw new HttpError(
                400,
                `subagentModels must be a list of at most ${String(MAX_SUBAGENT_MODELS)} models, each provider/modelId`,
            );
        }

        const chosen: string[] = [];

        for (const spec of models as string[]) {
            const slash = spec.indexOf("/");
            const model =
                slash > 0
                    ? this.models.getModel(spec.slice(0, slash), spec.slice(slash + 1))
                    : undefined;

            if (model === undefined) {
                throw new HttpError(400, `${spec} is not a model Pi knows (provider/modelId).`);
            }

            const key = `${model.provider}/${model.id}`;

            if (!chosen.includes(key)) {
                chosen.push(key);
            }
        }

        await this.#saveSubagentModels(chosen);
    }

    /** Status of the optional local Pulse Nano classifier bundle and ONNX runtime. */
    localClassifierStatus(user: User): LocalClassifierStatus {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        return this.localClassifier.status();
    }

    /**
     * The owner starts the on-demand Pulse Nano local classifier download. Runs in the background;
     * owner tabs hear each step via `hello.server.localClassifier`, and completion triggers a notice.
     */
    async setupLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const current = this.localClassifier.status();

        if (!current.runtimeAvailable) {
            throw new HttpError(400, current.detail);
        }

        if (
            current.state === "downloading" ||
            (current.state === "ready" && current.updateAvailable !== true)
        ) {
            return current;
        }

        const updating = current.state === "ready" && current.updateAvailable === true;
        const refresh = () => void this.#refreshClients().catch(() => {});
        const run = this.localClassifier.setupModel(refresh);

        this.ownerNotice(
            "info",
            updating
                ? `${user.name} started updating Pulse Nano to v${current.latestVersion ?? "latest"}.`
                : `${user.name} started the Pulse Nano local classifier download.`,
        );
        refresh();
        run.then(
            () => {
                this.ownerNotice(
                    "info",
                    updating
                        ? "Pulse Nano local classifier is updated and ready."
                        : "Pulse Nano local classifier is installed and ready.",
                );

                if (this.config.classifierModel === LOCAL_CLASSIFIER_SPEC) {
                    void this.localClassifier.warm().catch(() => {});
                }
            },
            (error: unknown) =>
                this.ownerNotice("warning", `The Pulse Nano download failed: ${describe(error)}`),
        ).finally(refresh);

        return this.localClassifier.status();
    }

    /** Remove the downloaded Pulse Nano weights and clear `classifierModel` if it pointed to them. */
    async removeLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        await this.localClassifier.removeModel();

        if (this.config.classifierModel === LOCAL_CLASSIFIER_SPEC) {
            this.config.classifierModel = undefined;
        }

        await this.#refreshClients();

        return this.localClassifier.status();
    }

    /**
     * The classifier models the owner may choose: those of providers with a stored sign-in or key,
     * plus the optional local Pulse Nano model once downloaded, as `{ spec, name, provider }`.
     * Pi Pocket names none itself.
     */
    classifierModels(user: User): { spec: string; name: string; provider: string }[] {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        const remote = this.models
            .getModelsOfType("classifier")
            .filter((model) => this.models.hasConfiguredAuth(model.provider))
            .map((model) => ({
                spec: `${model.provider}/${model.id}`,
                name: model.name,
                provider: model.provider,
            }));

        if (this.localClassifier.isReady()) {
            return [
                {
                    spec: LOCAL_CLASSIFIER_SPEC,
                    name: "Pulse Nano (Local CPU, Experimental)",
                    provider: "local",
                },
                ...remote,
            ];
        }

        return remote;
    }

    /**
     * The owner chooses the classifier model modules use when their own setting is empty (`provider/modelId`), or null
     * for none. It must be either the installed local Pulse Nano bundle or a classifier of a provider the owner signed in to.
     */
    async setClassifierModel(user: User, spec: unknown): Promise<void> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (spec === null || spec === "") {
            if (this.config.classifierModel !== undefined) {
                this.config.classifierModel = undefined;
                await this.#refreshClients();
            }

            return;
        }

        if (spec === LOCAL_CLASSIFIER_SPEC) {
            if (!this.localClassifier.isReady()) {
                throw new HttpError(
                    400,
                    `Download Pulse Nano first: ${this.localClassifier.status().detail}`,
                );
            }

            if (this.config.classifierModel !== LOCAL_CLASSIFIER_SPEC) {
                this.config.classifierModel = LOCAL_CLASSIFIER_SPEC;
                await this.#refreshClients();
            }

            void this.localClassifier.warm().catch(() => {});

            return;
        }

        const slash = typeof spec === "string" ? spec.indexOf("/") : -1;
        const model =
            typeof spec === "string" && slash > 0
                ? this.models.getModelOfType(
                      "classifier",
                      spec.slice(0, slash),
                      spec.slice(slash + 1),
                  )
                : undefined;

        if (model === undefined) {
            throw new HttpError(
                400,
                "classifierModel must be null, or a classifier model as provider/modelId.",
            );
        }

        if (!this.models.hasConfiguredAuth(model.provider)) {
            throw new HttpError(
                400,
                `Sign in to ${model.provider} first: ${model.provider}/${model.id} is not available.`,
            );
        }

        const key = `${model.provider}/${model.id}`;

        if (this.config.classifierModel !== key) {
            this.config.classifierModel = key;
            await this.#refreshClients();
        }
    }

    /**
     * The owner allows one model for subagents, or stops allowing it, and keeps the rest as they are now: what the
     * Providers sheet sends, so two quick taps, or two tabs, never undo each other. The list is read and written with no
     * wait between, so changes that come together all count. A model stopped need not be one Pi still knows. Returns the
     * list as it is then.
     */
    async allowSubagentModel(
        user: User,
        model: unknown,
        allowed: unknown,
    ): Promise<readonly string[]> {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner can do that");
        }

        if (typeof model !== "string" || typeof allowed !== "boolean") {
            throw new HttpError(400, "Send model (provider/modelId) and allowed (true or false).");
        }

        const current = this.config.subagentModels;
        let chosen = current.filter((each) => each !== model);

        if (allowed) {
            const slash = model.indexOf("/");
            const found =
                slash > 0
                    ? this.models.getModel(model.slice(0, slash), model.slice(slash + 1))
                    : undefined;

            if (found === undefined) {
                throw new HttpError(400, `${model} is not a model Pi knows (provider/modelId).`);
            }

            const key = `${found.provider}/${found.id}`;

            chosen = current.includes(key) ? [...current] : [...current, key];

            if (chosen.length > MAX_SUBAGENT_MODELS) {
                throw new HttpError(
                    400,
                    `At most ${String(MAX_SUBAGENT_MODELS)} models can be allowed for subagents.`,
                );
            }
        }

        await this.#saveSubagentModels(chosen);

        return this.config.subagentModels;
    }

    /**
     * Keep the models for subagents, rebuild the subagent tool to match, and tell the owner's tabs, the only ones whose
     * hello carries the list.
     */
    async #saveSubagentModels(chosen: readonly string[]): Promise<void> {
        const before = this.config.subagentModels;

        if (JSON.stringify(before) === JSON.stringify(chosen)) {
            return;
        }

        this.config.subagentModels = chosen;

        // The tool offers a model only while some are allowed: rebuilt now, for the next request of every session.
        if (this.loader.enabled(SUBAGENTS_FILE)) {
            try {
                await this.loader.reload(SUBAGENTS_FILE);
            } catch (error) {
                // A module's error can name the server's folders: the owner's to read.
                this.ownerNotice("error", `Subagents failed to reload: ${describe(error)}`);
            }
        }

        await this.#refreshClients((user) => user.role === "owner");
        // What changed: the checklist shows the rest.
        const added = chosen.filter((each) => !before.includes(each));
        const removed = before.filter((each) => !chosen.includes(each));
        const said = [
            ...(added.length === 0 ? [] : [`${added.join(", ")} allowed for subagents`]),
            ...(removed.length === 0
                ? []
                : [`${removed.join(", ")} no longer allowed for subagents`]),
        ];

        if (said.length > 0) {
            this.ownerNotice("info", `${said.join("; ")}.`);
        }
    }

    /** Send clients a fresh hello, every one or those of the people `to` names: what it carries changed. */
    async #refreshClients(to: (user: User) => boolean = () => true): Promise<void> {
        for (const client of this.#clients) {
            if (to(client.user)) {
                client.send("hello", this.#helloFor(client, await this.hello(client.user)));
            }
        }
    }

    // ─── Browser ────────────────────────────────────────────────────────────

    /** The browser is on while its extension module is: the owner turns both off together in Extensions. */
    browserOn(): boolean {
        return this.loader.extensionNames().includes(BROWSER_EXTENSION);
    }

    #browserEvent(conversationId: ConversationId, state: BrowserState) {
        return { conversationId: Number(conversationId), ...state };
    }

    // ─── Shutdown ───────────────────────────────────────────────────────────

    close(): Promise<void> {
        this.#closing ??= (async () => {
            clearTimeout(this.#sessionsTimer);
            clearTimeout(this.#usageTimer);
            this.#stopWebWatch?.();
            this.alerts.close();
            this.surfacePending.close();
            this.themes.close();
            await this.cacheKeeper.close();
            this.spend.close();
            this.limits.close();
            this.restarts.close();
            this.background.close();
            this.#unsetComponents?.();
            this.#unsubscribeCommits?.();
            this.#unsubscribeRunEnds?.();
            this.#unsubscribeApprovals?.();
            this.#unsubscribeBrowsers?.();
            this.guard.close();
            this.localClassifier.close();

            // Modules' cleanups may wait (closing a connection), but not for long: the rest must close too.
            const cleaned = this.loader?.close();

            // After the loader: its last changes could set it again.
            clearTimeout(this.#websTimer);

            for (const client of this.#clients) {
                client.send("closing", {});
            }

            for (const pending of this.#rooms.values()) {
                void pending.then(
                    (room) => room.close(),
                    () => {},
                );
            }

            this.providers.close();

            // A timer that holds the process: with nothing else to do, Node would end it here, before the rest closed.
            let limit: NodeJS.Timeout | undefined;

            await Promise.race([
                cleaned,
                new Promise<void>((resolve) => {
                    limit = setTimeout(resolve, CLEANUP_LIMIT_MS);
                }),
            ]);
            clearTimeout(limit);
            let storageClosed = false;

            try {
                // Close writes no outcome: running work resumes when the next process opens the storage.
                if (this.harness !== undefined) {
                    await this.harness.close(context);
                } else {
                    await this.#openingStorage?.close(context);
                }

                storageClosed = true;

                for (const env of this.#envs.values()) {
                    await env.cleanup(context);
                }
            } finally {
                // After the harness: a browser call cut off by the stop resumes as interrupted, not as failed.
                await this.browsers.closeAll({ final: true }).catch(() => {});

                if (storageClosed) {
                    this.#releaseLock?.();
                }
            }
        })();

        return this.#closing;
    }
}

/**
 * Continue on the runtime's calls: after Pi and the caller shaped a request, each shaper may replace the payload, the
 * last one closest to the wire. With no shaper, the call goes on untouched. A shaper may answer with a promise. One
 * that throws is logged and skipped: a faulty module must not fail the model call. A shaped call sends its whole
 * request: an Anthropic thread continuation would leave out the system blocks and tools a shaper may have changed.
 */
export function installRequestShaping(
    models: { streamSimple: ModelRuntime["streamSimple"] },
    shapers: readonly ModelRequestShaper[],
    log: (line: string) => void,
): void {
    const stream = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) => {
        if (shapers.length === 0) {
            return stream(model, context, options);
        }

        return stream(model, context, {
            ...options,
            disableContinuation: true,
            onPayload: async (payload, payloadModel) => {
                const asked = await options?.onPayload?.(payload, payloadModel);
                let next = asked ?? payload;
                let shaped = asked;

                for (const shape of [...shapers]) {
                    try {
                        const replaced = await shape(next, model);

                        if (replaced !== undefined) {
                            next = replaced;
                            shaped = replaced;
                        }
                    } catch (error) {
                        log(`A model request shaper failed and was skipped: ${describe(error)}`);
                    }
                }

                return shaped;
            },
        });
    };
}

/**
 * Pi Durable's coding tools, whose `read` shrinks and converts images with Photon, in a worker thread that exits when
 * idle. Without Photon's WebAssembly, `read` sends only images that fit the model's limits as they are.
 */
async function codingTools(log: (line: string) => void) {
    try {
        const node = import.meta.resolve("@earendil-works/pi-durable/images/node");

        // Where Pi Durable loads it from, so a missing package shows now and not on the first image.
        createRequire(node).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm");

        return createCodingTools({ images: await createNodePhotonImages() });
    } catch (error) {
        log(`read cannot shrink images, Photon is missing: ${describe(error)}`);

        return CodingTools;
    }
}
