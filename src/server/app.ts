/**
 * The Pi Pocket server core: one durable Harness over one SQLite file, shared by every session, every subagent, and
 * every connected browser. Browsers attach to a conversation's committed view; nothing a browser sees exists only in
 * memory, except who is connected, who is typing, and which tool calls wait for approval.
 *
 * What people ask of Pi lives in `commands.ts`, the people's side of a session in `collab.ts`, push notifications in
 * `alerts.ts`, provider sign-ins in `providers.ts`, and each conversation's shared live view in `room.ts`.
 */
import { type ManagedFolderProof, ManagedStorage } from "./managed-storage.ts";
import {
    WORKTREES_DISABLED_MESSAGE,
    WorktreeSpaceLedger,
    type WorktreeStorageFsOps,
} from "./worktree-storage.ts";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, homedir, loadavg } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
    getAgentDir,
    ModelRuntime,
    resolveModelScopeWithDiagnostics,
    SettingsManager,
    type Skill,
} from "@earendil-works/pi-coding-agent";
import {
    AgentDoc,
    type AgentState,
    type AnyTask,
    type CommitPublication,
    type Conversation,
    type ConversationId,
    type Cursor,
    defineExtension,
    type DocumentCommitChange,
    type EntryId,
    hook,
    ToolTask,
    Harness,
    type HarnessSettings,
    InboxDoc,
    type InboxState,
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
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
    type NodeSqliteDatabase,
    openNodeSqliteDatabase,
} from "@earendil-works/pi-durable/storage/sqlite/node";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { CodingTools, createCodingTools } from "@earendil-works/pi-durable/tools";
import { Alerts } from "./alerts.ts";
import { AssistantTurns } from "./assistant-turns.ts";
import { sweepAssets } from "./artifacts.ts";
import { Attribution, type Missing } from "./attribution.ts";
import { Browsers } from "./browser.ts";
import type { BrowserState } from "./browser/page.ts";
import { Collab, REACTIONS } from "./collab.ts";
import { Commands } from "./commands.ts";
import { ExtensionCompaction } from "./extension-compaction.ts";
import { ExtensionSessions } from "./extension-sessions.ts";
import { isolatedToolBlock } from "./isolated-workspace.ts";
import { workerCardPolicy } from "./team-tool-policy.ts";
import { scopedGuard } from "./app/guard-api.ts";
import { LinkedSessions } from "./linked-sessions.ts";
import { removeAvatar, saveAvatar } from "./avatars.ts";
import {
    APP_ROOT,
    ConfigStore,
    type ExtensionActivation,
    helloUser,
    modulesWith,
    type User,
} from "./config.ts";
import {
    ArtifactsDoc,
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
    type RunStop,
    type RemovedSession,
    type SessionMeta,
    SessionsDoc,
    SpendDoc,
    type SubagentRecord,
    SubagentsDoc,
    SurfacesDoc,
    ThingLiveGrantsDoc,
    ThingsDoc,
    type ThingLiveGrant,
    type ThingRecord,
    TurnsDoc,
    WorkspaceNamesDoc,
    type WorktreeReleaseRecord,
} from "./docs.ts";
import { AgentProcesses, inAgentProcess } from "./agent-process.ts";
import type { GroupStore } from "./group-activation.ts";
import { createGroupRegistry } from "./group-registry.ts";
import { useRecordsV2 } from "./record-fields.ts";
import * as stagedGroups from "./staged-groups.ts";
import { describe, HttpError } from "./errors.ts";
import { FolderWaits } from "./folder-waits.ts";
import { folders, within } from "./folders.ts";
import { lookAtPaths } from "./worktrees.ts";
import { ExtensionCommands } from "./extension-commands.ts";
import { ExtensionWebs, mayUse } from "./extension-web.ts";
import { FolderFavorites } from "./folder-favorites.ts";
import { WidgetLayouts } from "./widget-layouts.ts";
import { type LiveRow, type LiveWish, WidgetLive } from "./widget-live.ts";
import { WidgetWatch } from "./widget-watch.ts";
import { PaneWatch } from "./pane-watch.ts";
import { RecordWatch } from "./record-watch.ts";
import { SessionSharing, SharingDoc, type AppSharing } from "./sharing-docs.ts";
import { WorkspaceNames } from "./workspace-names.ts";
import { Gallery } from "./gallery.ts";
import { Goals } from "./goals.ts";
import {
    type ApprovalRequest,
    Approvals,
    type ModelRequestShaper,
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
import { Customizations } from "./customizations.ts";
import { ModuleEdits } from "./module-edits.ts";
import { Memory } from "./memory.ts";
import type { AgentTeams } from "./api/agents.ts";
import { classifyRunOutcome } from "./app/agents-api.ts";
import { modelList } from "./models.ts";
import { readPending as readPendingUpdate } from "./update-state.ts";
import { Updates } from "./updates.ts";
import { pocketPackage, pocketVersion } from "./versions.ts";
import { serverBuild } from "./build.ts";
import { presentedBuild } from "./entry-presentation.ts";
import { compactionReader, type ReserveModel } from "./compaction.ts";
import { configureHttp } from "./net.ts";
import { workspaceScheme } from "./paths.ts";
import { PiSessions } from "./pi-sessions.ts";
import { Hooks } from "./hooks.ts";
import { Inbox } from "./inbox.ts";
import { Pip, PIP_EXTENSION } from "./pip.ts";
import { setComponentSource } from "./surfaces/components.ts";
import { PendingActions } from "./surfaces/pending.ts";
import type { Surface } from "./surfaces/types.ts";
import { PipCompaction } from "./pip-compact.ts";
import { SessionCompaction } from "./session-compact.ts";
import { RepoWatches } from "./repo-watches.ts";
import { snippet } from "./projection.ts";
import type { PromptTemplate, SkillCommand } from "./prompts.ts";
import { Themes } from "./themes.ts";
import { LimitGate, type LimitTuning } from "./limit-gate.ts";
import {
    canRefreshUsage,
    isUsableUsageToken,
    KEY_INSPECTED_USAGE_PROVIDERS,
    UsageRefresher,
    UsageStore,
    type UsageProvider,
    type UsageRefreshResult,
    type UsageSnapshot,
} from "./usage.ts";
import { CacheKeeper } from "./cache-keeper.ts";
import { measureModelStreams } from "./timing.ts";
import { createModelRuntime } from "./pi-only-providers.ts";
import { Providers } from "./providers.ts";
import { ModelProviders } from "./app/model-providers-api.ts";
import { CustomProviders } from "./custom-providers.ts";
import { type EmbedderMessage, PushStore } from "./push.ts";
import { writeDropInConfig } from "./dropin-config.ts";
import { recordApplyChangesExecutor, recordHistory } from "./record-stores.ts";
import { recordTool } from "./app/record-tool.ts";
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
import { SeenLooks } from "./seen.ts";
import { BackgroundTasks } from "./background.ts";
import { SessionCleanup } from "./session-cleanup.ts";
import { WorkerPrograms } from "./worker-programs.ts";
import { WorkerSpace } from "./worker-space.ts";
import { runStartupPurgeIfScheduled } from "./sqlite-purge.ts";
import { Shares } from "./share.ts";
import { ThingHub } from "./thing-hub.ts";
import { Things } from "./things.ts";
import { CommandEnvs, HiddenValues, wrapEnv } from "./hidden.ts";
import { TurnNotes } from "./turn-notes.ts";
import { withQuietLimit } from "./deadline.ts";
import { AppEventBus } from "./app-events.ts";
import { approvedChoice } from "./extension-approvals.ts";
import { checkValues } from "./extension-points.ts";
import { PublicLinks } from "./public-links.ts";
import { Shell } from "./shell.ts";
import type { ProjectTrust, TrustChoice } from "./skills.ts";
import { Spend } from "./spend.ts";
import { Transcripts } from "./transcripts.ts";
import { TranscriptRecall } from "./transcript-recall.ts";
import { Watches } from "./watches.ts";
import { Workspace } from "./workspace.ts";
import {
    artifactAsset,
    artifactBody,
    artifactBundle,
    artifactOverview,
    type ArtifactOverviewEntry,
} from "./app/artifact-reads.ts";
import { createPocketHost } from "./app/host-factory.ts";
import {
    allowSubagentModel,
    classifierModels,
    extensionPreferences,
    extensions,
    extensionSettings,
    GUARD_FILE,
    guardStatus,
    localClassifierStatus,
    type OwnerSettingsAccess,
    extensionTurnedOn,
    reloadExtension,
    removeLocalClassifier,
    setApprovalRule,
    setClassifierModel,
    setDefaultModel,
    setExtensionEnabled,
    setExtensionSettings,
    setLimitWaitHours,
    setModelAutoCompactAt,
    setOnboarding,
    setPipCompactAt,
    setSubagentModels,
    setThemeDefault,
    setWorktreeCleanupDelayHours,
    setWorktreeCleanupOnComplete,
    setWorktreesEnabled,
    setupGuardModel,
    setupLocalClassifier,
    themeDefaultStillHere,
} from "./app/owner-settings.ts";
import { SkillsContext } from "./app/skills-context.ts";
import { anyDepth, DEPTH_OFF, readDepthFlags, type DepthFlags } from "./depth-flags.ts";
import { LoaderHooks } from "./loader-hooks.ts";
import { createOwnedStores, type OwnedStores } from "./owned-store-web.ts";
import { createAgentFacets, type AgentFacets } from "./agent-facet-web.ts";
import { createDepBuilder, type DepBuilder } from "./dep-npm-bridge.ts";
import { createKnots, type Knots } from "./knot-mesh.ts";
import { createDataService, type DataService } from "./data-web.ts";
import { knotIntentExecutor } from "./knot-intents.ts";

const context = BACKGROUND_CONTEXT;

/** How other devices reach this server, as reported by the launcher (`bin/pi-pocket.js`). */
export type AccessInfo = {
    mode: string;
    label: string;
    /** The address other devices should use, such as a tunnel's public https URL. */
    url?: string;
};

/** How long the server waits, when it stops, for extension modules' cleanups that wait. */
const CLEANUP_LIMIT_MS = 3000;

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
    customization?: true;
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

/** Read the short 7-character git HEAD SHA of `dir` without spawning git (returns undefined outside a git checkout). */
function readGitHeadSync(dir: string): string | undefined {
    try {
        const dotGitPath = join(dir, ".git");
        let gitDir = dotGitPath;
        let commonDir = dotGitPath;

        try {
            const pointer = readFileSync(dotGitPath, "utf8").trim();
            const match = /^gitdir:\s*(.+)$/.exec(pointer);

            if (match !== null) {
                gitDir = resolve(dir, match[1]!.trim());

                try {
                    const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();

                    commonDir = resolve(gitDir, common);
                } catch {
                    commonDir = gitDir;
                }
            }
        } catch {
            // `.git` is a directory, not a file.
        }

        const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();

        if (head.startsWith("ref:")) {
            const ref = head.slice(4).trim();

            if (!ref.startsWith("refs/") || ref.includes("..")) {
                return undefined;
            }

            const refPath = join(commonDir, ...ref.split("/"));

            try {
                const sha = readFileSync(refPath, "utf8").trim();

                return /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 7) : undefined;
            } catch {
                // Packed ref fallback.
                const packed = readFileSync(join(commonDir, "packed-refs"), "utf8");

                for (const line of packed.split(/\r?\n/)) {
                    if (line.endsWith(` ${ref}`)) {
                        const sha = line.split(" ")[0] ?? "";

                        return /^[0-9a-f]{7,64}$/i.test(sha) ? sha.slice(0, 7) : undefined;
                    }
                }

                return undefined;
            }
        }

        return /^[0-9a-f]{7,64}$/i.test(head) ? head.slice(0, 7) : undefined;
    } catch {
        return undefined;
    }
}

export type { ArtifactOverviewEntry } from "./app/artifact-reads.ts";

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
    worktreesDir?: string;
    supervised: boolean;
    log?: (line: string) => void;
    rotateOwnerToken?: boolean;
    /** Tests register scripted providers here. */
    configureModels?: (models: ModelRuntime) => void;
    /** Tests can inject a journal fault during activation or startup recovery. */
    groups?: GroupStore;
    /** Tests shorten the limit gate's waits (`limit-gate.ts`). */
    limits?: Partial<LimitTuning>;
    /** Tests inject a fetch for on-demand subscription usage refreshes (`usage.ts`). */
    usageFetch?: typeof fetch;
    worktreeFsOps?: WorktreeStorageFsOps;
    worktreeCompletionGraceMs?: number;
    /** The clock durable work runs by, such as scheduled messages. Tests move it ahead. */
    now?: () => number;
    /** How often to look whether the clock jumped ahead, in milliseconds (`watchClock`). Tests make it short. */
    clockCheckMs?: number;
    /** The browser to run for the Browser panel and tool; null for none. Undefined finds one on this machine. */
    browser?: string | null;
    /** A throwaway copy removes its profile as soon as the app closes. */
    waitForBrowserHelpers?: boolean;
    /** The home folder, whose `.agents/skills/` every session has. Undefined is Pi's: `$HOME`. Tests use their own. */
    home?: string;
    /** Restart the server, as Menu → Restart server does (`main.ts`); undefined where nothing can (tests). */
    restart?: () => void;
    /** Where Pi Pocket's own code is, for its updates; tests give a checkout of their own. */
    appRoot?: string;
}

/** Why a session whose worktree went takes no work, and where its work is. */
const releasedMessage = ({ branch, saved = [], branchWork }: WorktreeReleaseRecord) =>
    `This session's folder is gone: this worker's worktree was released after completion${
        branchWork === "gone"
            ? ""
            : ` (its work is on ${saved.length === 0 ? `the branch ${branch}` : saved.join(" and ")})`
    }. Start a new session or worker to continue.`;

/** How long the start waits for folders outside Pi Pocket's own. */
const START_LOOK_MS = 3000;

/** The depth services of one app (`depth-contracts.md`): each is there only while its flag is on. */
export interface DepthServices {
    readonly flags: DepthFlags;
    readonly ownedStores?: OwnedStores;
    readonly agentFacets?: AgentFacets;
    readonly depBuilder?: DepBuilder;
    readonly knots?: Knots;
}

/** Each service of a flag that is on. With every flag off, none: the app is 1.0.0-beta.3. */
function openDepth(app: PocketApp, flags: DepthFlags, registry: Registry): DepthServices {
    return Object.freeze({
        flags,
        ...(flags.ownedStores && { ownedStores: createOwnedStores(app) }),
        ...(flags.agentFacets && { agentFacets: createAgentFacets(app, registry) }),
        ...(flags.depBuilder && { depBuilder: createDepBuilder(app) }),
        ...(flags.universalKnots && { knots: createKnots(app) }),
    });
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
    readonly worktreesDir: string | undefined;
    readonly worktreeSpaceLedger = new WorktreeSpaceLedger();
    readonly worktreeFsOps: WorktreeStorageFsOps | undefined;
    readonly worktreeCompletionGraceMs: number | undefined;
    readonly supervised: boolean;
    readonly startedAt = Date.now();
    /** Names this run of the server to the owner's tabs. It grants nothing, and goes into no address, log, or file. */
    readonly boot = randomUUID();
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
    /** The owner's edits of the app's own modules. */
    moduleEdits!: ModuleEdits;
    /** Whether a change of the modules that send their extensions to PiP tunes each PiP now: once the harness opened. */
    #pipTuned = false;
    readonly commands = new Commands(this);
    readonly extensionCommands = new ExtensionCommands(this);
    readonly linkedSessions = new LinkedSessions(this);
    readonly extensionSessions = new ExtensionSessions(this);
    readonly extensionCompaction = new ExtensionCompaction(this);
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
    /** On-demand usage refresher with per-provider cooldowns (`usage.ts`). */
    readonly usageRefresher: UsageRefresher;
    /** Cached key eligibility for providers whose API-key prefix decides refreshability (e.g. MiniMax). */
    readonly #usageKeyEligible = new Map<string, boolean>();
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
    /** Authorized current-session pre-compaction recall and compaction source verification (`transcript-recall.ts`). */
    readonly transcriptRecall = new TranscriptRecall(this);
    /** Pi's sessions from the terminal, which the owner can continue here. */
    readonly piSessions = new PiSessions(this);
    /** PiP, the owner's assistant: its conversation, what its tools do, and the follows that report to it. */
    readonly pip = new Pip(this);
    /** Assistant mode's turns: a request to PiP and its answer, as the server knows them. */
    readonly assistantTurns = new AssistantTurns(this);
    /** PiP's context kept small: compacted sooner than a session's, with summaries of its own (`pip-compact.ts`). */
    readonly pipCompaction = new PipCompaction(this);
    /** Ordinary sessions' compactions: bounded, tail-preserving, tool-labeled serialization (`session-compact.ts`). */
    readonly sessionCompaction = new SessionCompaction(this);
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
    /** Changes to the app that the owner asked Pi for: the tap that turns a new drop-in on, and the tab they show in. */
    readonly customizations = new Customizations(this);
    readonly #groups: GroupStore;
    /** Each person's favorite working folders, shared by their devices. */
    readonly folderFavorites = new FolderFavorites(this);
    readonly workspaceNames = new WorkspaceNames(this);
    readonly widgetLayouts = new WidgetLayouts(this);
    readonly widgetWatch = new WidgetWatch(this);
    readonly paneWatch = new PaneWatch(this, MAX_PEEKS);
    readonly recordWatch = new RecordWatch(this);
    /** What a widget may read of a person's agents, when they allow it (`pi.live`, `widget-live.ts`). */
    readonly widgetLive = new WidgetLive(this);
    /** When each person last looked at each session, shared by their devices, in memory (`seen.ts`). */
    readonly seen = new SeenLooks(this);
    /** Artifacts published to anyone with their address (`share.ts`), which needs no sign-in. */
    readonly shares = new Shares(this);
    readonly thingHub = new ThingHub(this);
    readonly things: Things = new Things(this, this.thingHub);
    readonly sessionCleanup = new SessionCleanup(this);
    /** The scratch folders of workers (`worker-space.ts`). */
    readonly workerSpace = new WorkerSpace(this);
    /** The programs that workers left running (`worker-programs.ts`). */
    readonly workerPrograms = new WorkerPrograms(this);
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
    /** The depth services, set as the app opens (`depth-flags.ts`); all off by default. */
    depth: DepthServices = { flags: DEPTH_OFF };
    /** The beta 5 data engine (`data-web.ts`, `beta5-contracts.md`), set as the app opens. None until Track A1. */
    data: DataService | undefined;
    /** The depth tracks' hooks of the module loader (`loader-hooks.ts`). Empty while every depth flag is off. */
    readonly loaderHooks = new LoaderHooks((line) => this.#log(line));
    /** Core's own secrets: hidden in every session, and kept from Pi by Lancet Guard (`secrets.ts`). */
    readonly secrets: CoreSecrets;
    #websTimer: NodeJS.Timeout | undefined;
    /** Whose tabs the next `hello` for browser modules goes to: those who may use any of these. */
    readonly #websFor = new Set<WebAccess>();
    /** Whether everyone's tabs must hear `hello` again, for a change to the modules' commands. */
    #websAll = false;
    readonly #clients = new Set<Client>();
    readonly #rooms = new Map<ConversationId, Promise<Room>>();
    /** The model providers of extension modules, in Pi's runtime (`app/model-providers-api.ts`). */
    readonly modelProviders: ModelProviders;
    /** The process of each agent at work (`agent-process.ts`). */
    readonly agentProcesses: AgentProcesses;
    readonly #workspaceProviders = new Map<
        string,
        { token: symbol; provider: WorkspaceProvider }[]
    >();
    readonly #busy = new Map<ConversationId, NonNullable<LiveState["run"]>["taskId"]>();
    /** When each conversation's last run ended, since this server started: peek tiles show sessions done since a look. */
    readonly #endedAt = new Map<ConversationId, number>();
    /**
     * For each conversation, its last run's end: the time `#endedAt` got, and the submissions settled in the commit that
     * ended it. Assistant mode marks PiP's answers seen up to that time only for a turn in that list.
     */
    readonly #endedBy = new Map<ConversationId, { at: number; settled: ReadonlySet<number> }>();
    /**
     * Conversations whose last run ended because the model or provider failed (not stopped by someone), since this
     * server started: the session list marks them until their next run starts.
     */
    readonly #failed = new Map<ConversationId, string>();
    /** The newest stop cause recorded in each session (`RunFailureDoc.stop`), before the stop it names. */
    readonly #stopping = new Map<ConversationId, RunStop>();
    /** Why each session's last run was stopped, when Pi Pocket knows: until its next run. */
    readonly #stopped = new Map<ConversationId, RunStop>();
    /** How many commands each session runs in the background now (`background.ts`): the list and status line show it. */
    readonly #background = new Map<ConversationId, number>();
    /** When each busy conversation's run started: its first entry's time, so a restart keeps it. The Team bar shows it. */
    readonly #runAt = new Map<ConversationId, number>();
    /** The first entry of each busy conversation's run whose time `#runAt` holds, or is being read. */
    readonly #runFirst = new Map<ConversationId, EntryId>();
    /** The oldest card Pi waits on in each conversation (an open `ui` surface with a wait): it needs a person. */
    readonly #cards = new Map<ConversationId, { title: string; at: number }>();
    /** How many messages wait in each conversation's queue, for a lead's Team bar. */
    readonly #inbox = new Map<ConversationId, number>();
    /** Volatile live step reported by `team step` (kept in memory and cleared on run end, zero `SessionsDoc` writes). */
    readonly #steps = new Map<ConversationId, NonNullable<SessionMeta["step"]>>();
    readonly #agents = new Map<ConversationId, AgentState>();

    /** The newest chat message (not activity) of each conversation, for unread dots in the session list. */
    readonly #lastChat = new Map<string, { at: number; userId: string }>();
    /** Subagent conversation → the conversation that spawned it. */
    readonly #parents = new Map<ConversationId, ConversationId>();
    /** Each conversation's subagents, and those with a report on its way to it: for the board and the session list. */
    readonly #subagents = new Map<ConversationId, SubagentsOf>();
    /** Subagent conversation id → its name and stall state, kept in sync with `#subagents` for O(1) board lookups. */
    readonly #subagentMeta = new Map<
        ConversationId,
        { name: string; stall?: { since: number; told?: boolean } }
    >();
    /** Linked-session parent id → direct child session ids, kept in sync with `#sessions` for O(team) family lookups. */
    readonly #linkedChildren = new Map<number, Set<number>>();
    #sessions: Record<string, SessionMeta> = {};
    #sharing = new SessionSharing();
    /** Removed conversations and the only background folders their watches or sweeper may still use. */
    #removed = new Map<string, ManagedFolderProof | undefined>();
    /** The session each removed session was forked from: a live fork still reads its uploads through it. */
    #removedForks = new Map<string, SessionMeta["forkedFrom"]>();
    #sessionsTimer: NodeJS.Timeout | undefined;
    #usageTimer: NodeJS.Timeout | undefined;
    #pipTuneTimer: NodeJS.Timeout | undefined;
    #seenPruneTimer: NodeJS.Timeout | undefined;
    #clockTimer: NodeJS.Timeout | undefined;
    readonly #clockCheckMs: number;
    /** The harness clock's time of the earliest sleep not yet due, and the timer that resumes the harness then. */
    #wakeAt: number | undefined;
    #wakeTimer: NodeJS.Timeout | undefined;
    /** Whether startup resumed the harness: before, no wake resumes it (`#armWake`). */
    #resumed = false;
    #moveUpTimer: NodeJS.Timeout | undefined;
    readonly #pendingMoveUp = new Map<ConversationId, number>();
    /** Installed extensions. The harness selects the defaults; PiP keeps its own explicit list. */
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
    #storage: Storage | undefined;
    #openingStorage: Storage | undefined;
    #restoredThrough = 0;
    #closing: Promise<void> | undefined;
    readonly #log: (line: string) => void;
    readonly #configureModels: ((models: ModelRuntime) => void) | undefined;
    /** Request shapers from the extension modules the owner turned on (`host.shapeModelRequests`). */
    readonly #shapers: ModelRequestShaper[] = [];
    /** What the owner-settings endpoints (`app/owner-settings.ts`) need of this app's private state. */
    readonly #owner: OwnerSettingsAccess = {
        refreshClients: (to) => this.#refreshClients(to),
        log: (line) => this.#log(line),
    };
    /** Known models cached briefly for Pi Durable's frequent settings reads (`#harnessSettings`). */
    #modelCache:
        { models: readonly ReserveModel[]; providers: readonly unknown[]; at: number } | undefined;
    /** Short git HEAD commit of `APP_ROOT` captured at server boot, for live `restart needed` runtime facts. */
    readonly #bootHead: string | undefined;
    readonly #appRoot: string;
    readonly #home: string;
    /** The clock durable work runs by. */
    readonly now: () => number;

    private constructor(options: OpenOptions) {
        this.#configureModels = options.configureModels;
        this.#groups = options.groups ?? stagedGroups;
        this.#appRoot = options.appRoot ?? APP_ROOT;
        this.#bootHead = readGitHeadSync(this.#appRoot);
        this.#home = options.home ?? (process.env.HOME || homedir());
        this.now = options.now ?? Date.now;
        this.#clockCheckMs = options.clockCheckMs ?? 30_000;
        this.dataDir = options.dataDir;
        this.defaultCwd = options.defaultCwd;
        const rawWorktreesDir = options.worktreesDir?.trim();

        this.worktreesDir =
            rawWorktreesDir === undefined || rawWorktreesDir === ""
                ? undefined
                : workspaceScheme(rawWorktreesDir) !== undefined || rawWorktreesDir.includes("\0")
                  ? rawWorktreesDir
                  : resolve(rawWorktreesDir);
        this.worktreeFsOps = options.worktreeFsOps;
        this.worktreeCompletionGraceMs = options.worktreeCompletionGraceMs;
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
        this.agentProcesses = new AgentProcesses(this.canonicalDataDir, (line) => this.#log(line));
        this.modelProviders = new ModelProviders(this, {
            log: (line) => this.#log(line),
            closing: () => this.#closing !== undefined,
            changed: () => {
                this.#modelCache = undefined;
            },
            conversationOf: (sessionId) => this.#conversationOfSession(sessionId),
        });
        this.agentProcesses.onCommand = (...said) => this.workerPrograms.heard(...said);
        this.commandEnvs.add((run) => this.workerSpace.env(run));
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
                const kind: UsageProvider["kind"] = this.models.isUsingOAuth(providerId)
                    ? "subscription"
                    : "key";

                if (!canRefreshUsage(providerId, kind)) {
                    return undefined;
                }

                const resolved = await this.models.getAuth(providerId, { signal });

                if (
                    kind === "subscription" &&
                    !canRefreshUsage(providerId, "key") &&
                    resolved?.source !== undefined &&
                    resolved.source !== "OAuth"
                ) {
                    return undefined;
                }

                const key = resolved?.auth.apiKey;

                return isUsableUsageToken(providerId, key) ? key : undefined;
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
        this.browsers = new Browsers({
            dataDir: options.dataDir,
            ...(options.browser === undefined ? {} : { executable: options.browser }),
            waitForHelpers: options.waitForBrowserHelpers === true,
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
        const eligibleRecordRecipient = (user: User, source?: ConversationId) =>
            user.role !== "owner" &&
            mayUse(user, "view") &&
            (source === undefined || this.canSee(user, source));

        this.webs = new ExtensionWebs({
            recordTool: (api, name, context) =>
                recordTool(this, api, name, context, this.#restoredThrough),
            recordRecipient: (id, source) => {
                const user = this.config.userById(id);

                return !!user && eligibleRecordRecipient(user, source);
            },
            recordViewer: (id) => this.config.userById(id)?.role === "viewer",
            recordRecipients: (source) =>
                this.config.users
                    .filter((user) => eligibleRecordRecipient(user, source))
                    .map(({ id, name }) => ({ id, name })),
            recordChanged: (change) => {
                if (change.sharing) {
                    for (const client of this.#clients) {
                        if (client.user.role === "owner" || change.users?.has(client.user.id)) {
                            client.send("sharing", {});
                        }
                    }
                }

                if (change.collection) {
                    this.recordWatch.recordChanged(change);
                }
            },
            serviceChanged: (name) => this.recordWatch.serviceChanged(name),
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

            // Agent Teams can add or remove the strict lead indicator.
            this.#scheduleSessions();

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

        // Not with the default folder's own settings: `reloadSettings` adds them, as that folder may not answer.
        this.settings = SettingsManager.create(this.dataDir);
        await this.reloadSettings(START_LOOK_MS);

        try {
            configureHttp(
                this.settings.getHttpIdleTimeoutMs() || 2_147_483_647,
                this.settings.getGlobalSettings().httpProxy,
            );
        } catch (error) {
            this.#log(`HTTP setup failed, using Node defaults: ${describe(error)}`);
        }

        // Pi's runtime without the sign-ins Pi's own clients hold for Pi alone (`pi-only-providers.ts`).
        this.models = await createModelRuntime();
        // Innermost: observe the adapter payload only after the caller and all extension shapers finish.
        this.cacheKeeper.installPayloadObserver(this.models);
        installRequestShaping(this.models, this.#shapers, this.#log);
        this.providers.modelRefresh.watch(this.models);
        this.#configureModels?.(this.models);
        measureModelStreams(this.models);
        // Outside the timing wrapper: each attempt is timed on its own, not the wait before it.
        this.limits.install(this.models);
        // Outermost: it sees each real request finish, and replays it through the wrappers below.
        this.cacheKeeper.install(this.models);
        // Shapes Pi Durable's ordinary-session `CompactionTask.summarize` input without altering its lifecycle.
        this.sessionCompaction.install(this.models);
        await this.models.getAvailable().catch(() => []);
        await this.syncUsageEligibility();

        const registry = createGroupRegistry();
        const cards = workerCardPolicy(this);
        const guard = scopedGuard(this);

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
                sections: cards.sections,
                wraps: [...cards.wraps, this.linkedSessions.ownerApprovals.bash],
                // Core security hooks: restrict worker cards, isolate workspaces and hide secrets on results.
                hooks: [
                    ...cards.hooks,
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

                            return guard(call, api, context);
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
        this.depth = openDepth(this, readDepthFlags(this.dataDir), registry);
        this.webs.depth = this.depth;
        useRecordsV2(this.depth.flags.recordsV2);
        // Owned stores replay host-declared record changes with the module off (`record-stores.ts`).
        this.depth.ownedStores?.ops.register(
            "record.applyChanges",
            recordApplyChangesExecutor(this.webs.stores),
        );

        // And knot summaries and retirements, while knots are on (`knot-intents.ts`).
        const knots = this.depth.knots;

        if (knots !== undefined) {
            for (const kind of ["knot.upsertSummary", "knot.retire"] as const) {
                this.depth.ownedStores?.ops.register(kind, knotIntentExecutor(knots, kind));
            }
        }

        // Beta 5 seams (`beta5-contracts.md`): the data engine, and `web.native` over `host.loadNativeAddon`.
        this.data = createDataService(this);
        this.webs.data = this.data;

        const host = createPocketHost(this, registry, {
            shapers: this.#shapers,
            restoredThrough: () => this.#restoredThrough,
        });

        this.webs.native = host.loadNativeAddon as ExtensionWebs["native"];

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

        const builtIn = join(APP_ROOT, "src", "server", "extensions");

        this.moduleEdits = new ModuleEdits(join(dropIn, ".edits"), builtIn, this.config);
        this.moduleEdits.open();
        this.loader = new ExtensionLoader(
            registry,
            host,
            { builtIn, dropIn },
            (file) => this.config.extensionChoice(file),
            {
                webs: this.webs,
                // None while every depth flag is off: the loader then runs no hook at all.
                ...(anyDepth(this.depth.flags) && { hooks: this.loaderHooks }),
                recordHistory: (module) => recordHistory(this.#storage, module),
                edits: this.moduleEdits,
                groups: this.#groups,
                editFailed: (file, revision, why) =>
                    void this.customizations.editFailed(file, revision, why),
                holdSave: (file, event, card) => this.customizations.holdSave(file, event, card),
                powers: {
                    check: (file, reach, disk) => this.customizations.checkReach(file, reach, disk),
                    approve: (file, reach, approved) =>
                        this.customizations.approveReach(file, reach, approved),
                },
                turnOff: (file) => {
                    if (this.config.extensionChoice(file) === true) {
                        this.config.setExtensionEnabled(file, false);
                    }
                },
                // What a module's load says can name the server's folders, or quote a provider: the owner's to read.
                notify: (level, message) => this.ownerNotice(level, message),
                // A module that sends its extensions to PiP came or went: each PiP runs with the list now. Before the
                // harness opens, the start's own tune does it. Debounced so bursty module edits tune once.
                pipChanged: () => {
                    if (this.#pipTuned && this.#closing === undefined) {
                        clearTimeout(this.#pipTuneTimer);
                        this.#pipTuneTimer = setTimeout(() => {
                            this.#pipTuneTimer = undefined;

                            if (this.#closing !== undefined) {
                                return;
                            }

                            void this.pip
                                .tuneAll((line) => this.#log(line))
                                .catch((error: unknown) => {
                                    if (!this.isClosingError(error)) {
                                        this.#log(
                                            `PiP's extensions not updated: ${describe(error)}`,
                                        );
                                    }
                                });
                        }, 200);
                    }
                },
            },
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
        this.#storage = storage;
        this.#openingStorage = storage;
        // A drop-in's record contract must fit even on the first load, before it can install anything.
        await this.loader.loadAll();
        await this.modelProviders.loaded();
        this.harness = await Harness.open(
            storage,
            {
                models: this.models,
                registry,
                settings: this.#harnessSettings(),
                telemetry: this.sessionCompaction.telemetry,
                now: this.now,
                // Pocket arms the wake for sleeping tasks itself, so a clock jump can arm it again (`#armWake`).
                onWake: (wake) => this.#armWake(wake.at),
                env: ({ conversationId, cwd }) =>
                    this.#wrapped(conversationId, cwd ?? this.defaultCwd),
                conversationCreated: async (tx, conversation) => {
                    // Every conversation gets the app's documents up front, so views can read them from the start.
                    await tx.doc(AuthorsDoc, conversation.id);
                    await tx.doc(ArtifactsDoc, conversation.id);
                    await tx.doc(SubagentsDoc, conversation.id);
                },
                onReport: (report) => {
                    if (this.isClosingError(report.error)) {
                        return;
                    }

                    this.notice("warning", describe(report.error));
                },
            },
            context,
        );

        this.#openingStorage = undefined;
        const conversations = await this.#recover(storage);

        this.background.startSweeping();
        await this.spend.load(conversations);
        this.things.indexCommitted((await this.harness.snapshot(ThingsDoc, context))?.items);
        this.widgetLive.indexCommitted(
            (await this.harness.snapshot(ThingLiveGrantsDoc, context))?.items,
        );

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

            // An assistant mode turn shows the calls its run waits on.
            this.assistantTurns.notify(id);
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
        this.#pipTuned = true;
        await this.pip.tuneAll((line) => this.#log(line));
        // A restart must not resume work for a person who no longer has steering access.
        await this.#cancelRevoked(conversations);
        // Before any work goes on: an old process could still write.
        await this.agentProcesses.sweep();
        await this.#recoverWorktrees();
        // Knots move to their host tables (by verified backup only) before owned-store intents resume (beta 5 §2.2).
        await this.depth.knots?.store.ready().catch(() => {});
        this.harness.resume();
        this.#resumed = true;
        this.#armWake(this.#wakeAt);
        this.surfacePending.resume();
        this.#seenPruneTimer = setInterval(() => this.seen.prune(), 3_600_000);
        this.#seenPruneTimer.unref();
        this.#watchClock();
        void this.linkedSessions
            .sweep()
            .catch((error: unknown) =>
                this.#log(`linked session reports not swept: ${describe(error)}`),
            );
        void this.sessionCleanup
            .resume()
            .catch((error: unknown) => this.#log(`Removals could not go on: ${describe(error)}`))
            .finally(() => {
                if (this.#closing === undefined) {
                    this.sessionCleanup.autoWorktreeCleanup.start();
                }
            });
        // Asset bytes that a deleted artifact left, if a restart cut its sweep off (`artifacts.ts`).
        void sweepAssets(this).catch((error: unknown) =>
            this.#log(`Unused artifact assets could not be removed: ${describe(error)}`),
        );
        void this.things
            .sweep()
            .catch((error: unknown) =>
                this.#log(`Unused widget data could not be removed: ${describe(error)}`),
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
        this.#sharing = new SessionSharing(await this.harness.snapshot(SharingDoc, context));
        this.#sessions = { ...((await this.harness.snapshot(SessionsDoc, context))?.items ?? {}) };
        this.#rebuildLinkedChildren();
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
                    const started = await this.#storageEntryTime(storage, live.run.first);

                    if (started !== undefined) {
                        this.#runAt.set(id, started);
                        this.#runFirst.set(id, live.run.first!);
                    }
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
                const surfaces = (await this.harness.snapshot(SurfacesDoc, id, context))?.items;

                // An action a restart cut off between its record and its delivery.
                this.surfacePending.note(id, surfaces);
                this.#noteCards(id, surfaces);
                this.#noteInbox(id, await this.harness.snapshot(InboxDoc, id, context));
            }

            cursor = page.next;
        } while (cursor !== undefined);

        await this.attribution.repair(unrecorded);
        await this.shell.recover(storage);

        return conversations;
    }

    /** Every commit, as Pi Durable publishes it: what the app keeps in memory follows it, and so do the open views. */
    #committed(publication: CommitPublication): void {
        let sessionsChanged = false;
        let alreadyPaid = false;
        // How each run in this commit stopped, read before the live document ends it: both land here, in either order.
        const failedNow = new Map<ConversationId, string>();
        const abortedNow = new Set<ConversationId>();
        // The submissions this commit settled, and the conversations it touched: assistant turns wake after it.
        const settledNow = new Map<ConversationId, Set<number>>();
        const entryTimes = new Map<EntryId, number>();
        const touched = new Set<ConversationId>();

        for (const change of publication.changes) {
            if (change.type === "entry") {
                if (change.value.kind === "pi.reset") {
                    this.linkedSessions.ownerApprovals.invalidate(change.value.conversationId);
                }

                touched.add(change.value.conversationId);
                const at = (change.value.model?.[0] as { timestamp?: number } | undefined)
                    ?.timestamp;

                if (typeof at === "number" && Number.isFinite(at)) {
                    entryTimes.set(change.value.id, at);
                }
            } else if (change.type === "document" && change.conversationId !== undefined) {
                touched.add(change.conversationId);
            }

            if (change.type !== "submission") {
                continue;
            }

            touched.add(change.value.conversationId);

            if (change.value.status === "done" || change.value.status === "unanswered") {
                this.linkedSessions.ownerApprovals.settled(
                    change.value.conversationId,
                    change.value.requestId,
                );
                const settled = settledNow.get(change.value.conversationId) ?? new Set<number>();

                settled.add(Number(change.value.id));
                settledNow.set(change.value.conversationId, settled);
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
                this.widgetLive.changed();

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
                if (
                    this.#documentCommitted(change, failedNow, abortedNow, settledNow, entryTimes)
                ) {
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

        // Keep the in-memory recall control index synchronized with committed entries (zero DB reads/writes).
        this.transcriptRecall.observeCommit(publication);
        this.shell.observeCommit(publication);

        // After `#endedBy` is set above: a turn that wakes for its run's end reads when PiP became idle.
        for (const id of touched) {
            if (this.#sessions[String(id)]?.pip !== undefined) {
                this.assistantTurns.notify(id);
            }
        }
    }

    /**
     * Pi started work in session `id` at `at`: it moves up the list, as a message sent there does, whatever started it
     * (a scheduled message, a subagent's report, a message sent again after a restart). One moved up since `at` (a
     * message through `Commands.submit` moves it too) is left as it is. Coalesced across bursts so parallel worker
     * starts/resumes share one `SessionsDoc` commit (or zero when `Commands.submit` already moved them up).
     */
    #movedUp(id: ConversationId, at: number): void {
        if (this.#closing !== undefined) {
            return;
        }

        const prev = this.#pendingMoveUp.get(id) ?? 0;

        if (at > prev) {
            this.#pendingMoveUp.set(id, at);
        }

        if (this.#moveUpTimer !== undefined) {
            return;
        }

        this.#moveUpTimer = setTimeout(() => {
            this.#moveUpTimer = undefined;

            if (this.#closing !== undefined || this.#pendingMoveUp.size === 0) {
                this.#pendingMoveUp.clear();

                return;
            }

            const batch = [...this.#pendingMoveUp];

            this.#pendingMoveUp.clear();

            const needed = batch.filter(([cid, when]) => {
                const meta = this.#sessions[String(cid)];

                return meta !== undefined && meta.updatedAt < when;
            });

            if (needed.length === 0) {
                return;
            }

            void this.harness
                .commit(async (tx) => {
                    const items = (await tx.doc(SessionsDoc)).items;
                    const now = Date.now();

                    for (const [cid, when] of needed) {
                        const meta = items[String(cid)];

                        if (meta !== undefined && meta.updatedAt < when) {
                            meta.updatedAt = now;
                        }
                    }
                }, context)
                .catch((error: unknown) => {
                    if (!this.isClosingError(error)) {
                        this.log(`session not moved up: ${describe(error)}`);
                    }
                });
        }, 100);
    }

    /**
     * The sharing graph changed: Knots (flag `universalKnots`) checks its roles again. An error is reported and never
     * reaches the commit path. Optional while Knots has no `sharingChanged` (Track 5).
     */
    #knotsSharingChanged(): void {
        const knots = this.depth.knots as { sharingChanged?: () => Promise<void> } | undefined;

        if (knots?.sharingChanged === undefined) {
            return;
        }

        // After the commit, and an error thrown at once is caught as well as a rejection.
        void Promise.resolve()
            .then(() => knots.sharingChanged?.())
            .catch((error: unknown) => {
                console.error("Knots could not apply a sharing change:", error);
            });
    }

    /** A document changed: the views that show it update. True when the session list changed too. */
    #documentCommitted(
        change: Extract<DocumentCommitChange, { type: "document" }>,
        failedNow: ReadonlyMap<ConversationId, string>,
        abortedNow: ReadonlySet<ConversationId>,
        settledNow: ReadonlyMap<ConversationId, ReadonlySet<number>>,
        entryTimes: ReadonlyMap<EntryId, number>,
    ): boolean {
        const kind = change.record.kind;
        const id = change.conversationId;
        // A retired document reads as none.
        const value = change.kind === "change" ? change.value : null;
        let sessionsChanged = false;

        if (kind === SharingDoc.definition.kind && value) {
            const before = this.#sharing;

            this.#sharing = new SessionSharing(value as AppSharing);

            if (before.restricted || this.#sharing.restricted) {
                const changed = new Set<string>();

                for (const user of this.config.users) {
                    if (user.role === "owner" || user.sessions !== undefined) {
                        continue;
                    }

                    if (this.#sharing.lostAccess(before, user)) {
                        changed.add(user.id);
                        void this.#accessChanged(user.id);
                    } else if (before.lostAccess(this.#sharing, user)) {
                        changed.add(user.id);
                    }
                }

                for (const client of this.#clients) {
                    this.#recheckTab(client, client.user, before);

                    // A new grant must not let the tab save its newly visible session under the old stamp.
                    if (changed.has(client.user.id)) {
                        client.send("session-access", this.sessionUser(client.user));
                    }

                    this.recordWatch.revalidate(client);
                }

                this.things.revalidateAll();
                this.#peopleChanged();
                sessionsChanged = true;
            }

            this.#knotsSharingChanged();
        }

        if (kind === ThingsDoc.definition.kind) {
            this.things.indexCommitted(
                (value as { items: Record<string, ThingRecord> } | null)?.items,
            );
        }

        if (kind === ThingLiveGrantsDoc.definition.kind) {
            this.widgetLive.indexCommitted(
                (value as { items: Record<string, ThingLiveGrant> } | null)?.items,
            );
        }

        if (
            kind === BackgroundDoc.definition.kind &&
            id !== undefined &&
            this.#noteBackground(id, value as { items: Record<string, BackgroundTask> } | null)
        ) {
            sessionsChanged = true;
        }

        if (
            kind === InboxDoc.definition.kind &&
            id !== undefined &&
            this.#noteInbox(id, value as InboxState | null)
        ) {
            sessionsChanged = true;
        }

        // Why a run stops is stored before the stop, so the run's end below finds it here.
        if (kind === RunFailureDoc.definition.kind && id !== undefined) {
            const stop = (value as { stop?: RunStop } | null)?.stop;

            if (stop === undefined) {
                this.#stopping.delete(id);
            } else {
                this.#stopping.set(id, stop);
            }
        }

        if (kind === "pi.live" && id !== undefined) {
            const run = (value as LiveState | null)?.run;
            const wasBusy = this.#busy.has(id);
            const busy = run !== undefined;

            if (run !== undefined) {
                this.#busy.set(id, run.taskId);

                if (!wasBusy) {
                    this.#runAt.set(id, Date.now());
                }

                this.#readRunStart(id, run, entryTimes);
            } else {
                this.#busy.delete(id);
                this.#runAt.delete(id);
                this.#runFirst.delete(id);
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
                // A cause recorded since the last run ended is this run's (none is recorded while idle). A run that
                // ended by itself after its stop was asked for was not stopped.
                const recorded = this.#stopping.get(id);
                const stop =
                    outcome === "aborted" &&
                    recorded !== undefined &&
                    recorded.at >= (this.#endedAt.get(id) ?? 0)
                        ? recorded
                        : undefined;

                if (stop === undefined) {
                    this.#stopped.delete(id);
                } else {
                    this.#stopped.set(id, stop);
                }

                if (!busy && this.#sessions[String(id)] !== undefined) {
                    const at = Date.now();

                    this.#endedAt.set(id, at);
                    this.#endedBy.set(id, { at, settled: settledNow.get(id) ?? new Set() });
                }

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
                                  ...(stop === undefined ? {} : { stop }),
                              }),
                    });
                }

                if (busy) {
                    // A new run starts over: whether it fails, why it stops, and its live step are its own to say.
                    this.#steps.delete(id);
                    this.#failed.delete(id);
                    this.#stopped.delete(id);
                    this.#storeRunFailure(id, undefined, this.now());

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
            let removed = false;

            this.#sessions = {
                ...((value as { items?: Record<string, SessionMeta> } | null)?.items ?? {}),
            };

            for (const key of Object.keys(before)) {
                if (!Object.hasOwn(this.#sessions, key)) {
                    const num = Number(key);

                    this.#steps.delete(num as unknown as ConversationId);
                    this.seen.forgetSession(num);
                    removed = true;
                }
            }

            if (removed) {
                this.things.revalidateAll();
            }

            // What removes a worktree asks at once where each session works (`inWorktree`).
            void lookAtPaths(
                Object.entries(this.#sessions).flatMap(([key, meta]) =>
                    meta.cwd === before[key]?.cwd &&
                    meta.worktree?.path === before[key]?.worktree?.path
                        ? []
                        : [meta.cwd, meta.worktree?.path].filter((path) => path !== undefined),
                ),
            );

            this.#rebuildLinkedChildren();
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

                this.paneWatch.revalidate(client);

                for (const peek of client.peeks ?? []) {
                    if (!this.canSee(client.user, peek)) {
                        client.peeks?.delete(peek);
                        this.#unpeek(client, peek);
                    }
                }
            }
        } else if (kind === FolderFavoritesDoc.definition.kind) {
            this.folderFavorites.committed(value as { users: Record<string, string[]> } | null);
        } else if (kind === WorkspaceNamesDoc.definition.kind) {
            this.workspaceNames.committed(value as Parameters<WorkspaceNames["committed"]>[0]);
        } else if (kind === MemoryDoc.definition.kind) {
            this.memory.committed();
        } else if (ROOM_DOCS.has(kind) && id !== undefined) {
            if (kind === ChatDoc.definition.kind) {
                if (this.#noteChat(id, (value as { messages?: ChatMessage[] } | null)?.messages)) {
                    sessionsChanged = true;
                }
            } else if (kind === SurfacesDoc.definition.kind) {
                const items = (value as { items?: Record<string, Surface> } | null)?.items;

                this.alerts.announceSurfaces(id, items);
                this.surfacePending.note(id, items);

                // A card Pi waits on needs a person, as a call waiting for approval does.
                if (this.#noteCards(id, items)) {
                    sessionsChanged = true;
                }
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

        const app = this;
        const stream = () => this.streamSettings();

        const knownModels = (): readonly ReserveModel[] => {
            const now = Date.now();
            const providers = safe(() => this.models.getProviders()) ?? [];
            const cached = this.#modelCache;

            if (
                cached === undefined ||
                now - cached.at >= 5_000 ||
                providers.length !== cached.providers.length ||
                providers.some((provider, index) => provider !== cached.providers[index])
            ) {
                this.#modelCache = {
                    models: safe(() => this.models.getModels()) ?? [],
                    providers,
                    at: now,
                };
            }

            return this.#modelCache!.models;
        };

        // Every model Pi knows, so each gets room for its summary when Pi's settings set no reserve (`compaction.ts`),
        // plus any owner-chosen per-model ordinary-session auto-compaction thresholds.
        const compaction = compactionReader(
            settings,
            (line) => this.#log(line),
            knownModels,
            () => this.config.modelAutoCompactAt,
        );

        return {
            // A phase can wait for hours without changing state; repeated process kills must not park it.
            restartLimit: Infinity,
            // PiP selects its own list by name. Change the defaults, not stored agent state, so existing sessions
            // follow the switch and turn back without losing their settings. Keep the checks on bash in either mode.
            get extensions() {
                const installed = app.#registry?.snapshot().installed();

                return app.freehand
                    ? installed?.filter(({ name }) =>
                          [
                              "pocket-core",
                              "pocket-freehand",
                              "pocket-plan",
                              "pocket-guard",
                          ].includes(name),
                      )
                    : installed?.filter(({ name }) => name !== PIP_EXTENSION);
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
        this.requireWorktreeNotReleased(id);

        return this.#wrapped(id, this.cwdOf(id));
    }

    /** A folder's environment, with what extensions add to each command and hide from its output in this session. */
    #wrapped(id: ConversationId, cwd: string): ExecutionEnv {
        // Each command hides core's secrets as they are now.
        this.secrets.sync();

        return withQuietLimit(
            wrapEnv(
                this.#env(id, cwd),
                Number(id),
                cwd,
                this.isIsolatedWorkspace(cwd) ? undefined : this.commandEnvs,
                this.hidden,
            ),
            () => this.background.commandQuietMs,
        );
    }

    #env(id: ConversationId, cwd: string): ExecutionEnv {
        const scheme = this.workspaceScheme(cwd);

        if (scheme !== undefined) {
            const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

            if (provider === undefined) {
                throw new Error(`No workspace provider is registered for URI scheme ${scheme}`);
            }

            return provider.env(cwd);
        }

        return this.agentProcesses.env(Number(id), cwd);
    }

    // ─── Clients ────────────────────────────────────────────────────────────

    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
        exceptUser?: string,
    ): void {
        this.#log(`[${level}] ${message}`);

        for (const client of this.#clients) {
            // Server-wide notices can name other sessions' folders: people invited to one session do not get them. One
            // about PiP reaches the tabs with its panel open too: the panel has no notices of its own.
            const reaches =
                conversationId === undefined
                    ? client.user.sessions === undefined &&
                      (client.user.role === "owner" || !this.#sharing.restricted)
                    : (client.conversationId === conversationId ||
                          client.pip?.conversationId === conversationId) &&
                      this.canSee(client.user, conversationId);

            if (reaches && client.user.id !== exceptUser) {
                client.send("notice", {
                    level,
                    message,
                    ...(conversationId === undefined ? { global: true } : {}),
                });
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

    /**
     * The owner notices of the start that no tab received (the knots' read-only or held notice, for one): the owner's
     * first tab gets them when it connects. Undefined once an owner tab connected.
     */
    #startNotices: { level: "info" | "warning" | "error"; message: string }[] | undefined = [];

    /** A notice for the owner's tabs alone: about what only they may change. */
    ownerNotice(level: "info" | "warning" | "error", message: string): void {
        this.#log(`[${level}] ${message}`);

        for (const client of this.#clients) {
            if (client.user.role === "owner") {
                client.send("notice", { level, message, global: true });
            }
        }

        if (this.#startNotices !== undefined && this.#startNotices.length < 20) {
            this.#startNotices.push({ level, message });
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

    /** Every open view builds itself again: what it shows from outside its documents changed (a model's sign-in). */
    refreshViews(): void {
        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => room.schedule(),
                () => {},
            );
        }
    }

    /** A provider came or went, or its sign-in changed: refresh key eligibility and tell the owner's tabs. */
    providersChanged(): void {
        void this.syncUsageEligibility().finally(() => this.#usageChanged());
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
        this.seen.attached(client);
        this.#sendPip(client);
        this.#sendUsage(client);

        if (client.user.role === "owner" && this.themes.failure !== undefined) {
            client.send("notice", { level: "warning", message: this.themes.failure, global: true });
        }

        if (client.user.role === "owner" && this.#startNotices !== undefined) {
            for (const notice of this.#startNotices) {
                client.send("notice", { ...notice, global: true });
            }

            this.#startNotices = undefined;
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
            this.paneWatch.drop(client);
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
        this.paneWatch.drop(client);
        this.widgetWatch.drop(client);
        this.recordWatch.drop(client);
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

    /** The widgets a connection has open: it gets their events until it sends another list (`widget-watch.ts`). */
    setWidgets(
        user: User,
        connection: string,
        ids: readonly string[],
        seq: number,
        fresh: readonly string[] = [],
        live: Readonly<Record<string, LiveWish>> = {},
    ): void {
        for (const client of this.#clients) {
            if (client.user.id === user.id && client.connection === connection) {
                this.widgetWatch.set(client, ids, seq, fresh, live);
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
     * Inspect local credentials for providers whose API-key shape determines whether on-demand usage applies
     * (e.g. MiniMax Coding Plan keys vs pay-as-you-go `sk-api-` keys). Never sends network requests.
     */
    async syncUsageEligibility(): Promise<void> {
        const configured = new Set(
            this.providers
                .list(true)
                .filter((provider) => provider.configured)
                .map((provider) => provider.id),
        );

        await Promise.all(
            [...KEY_INSPECTED_USAGE_PROVIDERS].map(async (providerId) => {
                if (!configured.has(providerId) && !this.models.hasConfiguredAuth(providerId)) {
                    this.#usageKeyEligible.delete(providerId);

                    return;
                }

                const resolved = await this.models.getAuth(providerId).catch(() => undefined);

                this.#usageKeyEligible.set(
                    providerId,
                    isUsableUsageToken(providerId, resolved?.auth.apiKey),
                );
            }),
        );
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

        const entryOf = (id: string, name: string, configured: boolean) => {
            const kind = kindOf(id);
            const refreshable =
                configured &&
                canRefreshUsage(id, kind) &&
                (!KEY_INSPECTED_USAGE_PROVIDERS.has(id) || this.#usageKeyEligible.get(id) === true);

            return {
                id,
                name,
                kind,
                ...(refreshable ? { refreshable: true as const } : {}),
            };
        };

        for (const provider of this.providers.list(true)) {
            if (provider.configured) {
                known.set(provider.id, entryOf(provider.id, provider.name, true));
            }
        }

        // A provider that answered but is not listed as signed in (a key in the environment) still has numbers.
        for (const id of this.usage.seen()) {
            if (!known.has(id)) {
                known.set(
                    id,
                    entryOf(
                        id,
                        this.models.getProvider(id)?.name ?? id,
                        this.models.hasConfiguredAuth(id),
                    ),
                );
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

    /** Fetch fresh usage on demand for configured refreshable providers (or one named provider), subject to cooldown. */
    async refreshUsage(providerId?: string, signal?: AbortSignal): Promise<UsageRefreshResult> {
        await this.syncUsageEligibility();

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

        // Assistant mode shows PiP's answer to a turn without its panel.
        return this.assistantTurns.following(userId, id);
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
            .filter((each) =>
                scope === undefined
                    ? viewer.role === "owner" ||
                      each.sessions === undefined ||
                      each.sessions.some((id) =>
                          this.canSee(viewer, Number(id) as unknown as ConversationId),
                      )
                    : scope.some((id) =>
                          this.canSee(each, Number(id) as unknown as ConversationId),
                      ),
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
                    : {
                          sessions: each.sessions
                              .map(Number)
                              .filter((id) => this.canSee(viewer, id as unknown as ConversationId)),
                      }),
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

        // A single-session invitation is an independent grant and an absolute upper bound.
        return user.sessions === undefined
            ? this.#sharing.allows(user, root)
            : user.sessions.includes(String(root));
    }

    mayInviteToSession(user: User, session: string) {
        return user.role === "owner" || !this.#sharing.bound(session);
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

        const before = this.#background.get(id) ?? 0;

        if (running === before) {
            return false;
        }

        if (running === 0) {
            this.#background.delete(id);
        } else {
            this.#background.set(id, running);
        }

        if (running < before) {
            void this.linkedSessions.closeLeft(this.rootOf(id));
        }

        return true;
    }

    /** Keep the oldest card Pi waits on in a conversation. True when what the list shows changed. */
    #noteCards(id: ConversationId, items: Record<string, Surface> | undefined): boolean {
        let oldest: { title: string; at: number } | undefined;

        for (const surface of Object.values(items ?? {})) {
            if (
                surface.status === "open" &&
                surface.wait !== undefined &&
                (oldest === undefined || surface.createdAt < oldest.at)
            ) {
                oldest = { title: surface.title, at: surface.createdAt };
            }
        }

        const kept = this.#cards.get(id);

        if (kept?.title === oldest?.title && kept?.at === oldest?.at) {
            return false;
        }

        if (oldest === undefined) {
            this.#cards.delete(id);
        } else {
            this.#cards.set(id, oldest);
        }

        return true;
    }

    /** Count the messages that wait in a conversation's queue, as `team list` does. True when the count changed. */
    #noteInbox(id: ConversationId, doc: InboxState | null | undefined): boolean {
        const count = (doc?.items ?? []).filter((item) => item.mode !== "write").length;

        if (count === (this.#inbox.get(id) ?? 0)) {
            return false;
        }

        if (count === 0) {
            this.#inbox.delete(id);
        } else {
            this.#inbox.set(id, count);
        }

        return true;
    }

    /**
     * Take a run's start from its first entry, once it has one: the time a restart reads back too. Until then, the moment
     * this server saw it start stands.
     */
    #readRunStart(
        id: ConversationId,
        run: NonNullable<LiveState["run"]>,
        entryTimes: ReadonlyMap<EntryId, number>,
    ): void {
        const first = run.first;

        if (first === undefined || this.#runFirst.get(id) === first) {
            return;
        }

        this.#runFirst.set(id, first);
        const committedAt = entryTimes.get(first);

        if (committedAt !== undefined) {
            this.#runAt.set(id, committedAt);

            return;
        }

        // After the commit that called it: no commit starts while one is published.
        setImmediate(() => {
            if (this.#closing !== undefined) {
                return;
            }

            void this.#entryTime(first).then((at) => {
                if (
                    at !== undefined &&
                    this.#closing === undefined &&
                    this.#runFirst.get(id) === first &&
                    this.#busy.has(id)
                ) {
                    this.#runAt.set(id, at);
                    this.#scheduleSessions();
                }
            });
        });
    }

    get closing(): boolean {
        return this.#closing !== undefined;
    }

    isClosingError(error: unknown): boolean {
        return (
            this.#closing !== undefined && /(?:Harness|Session) is closed\b/.test(describe(error))
        );
    }

    runAt(id: ConversationId): number | undefined {
        return this.#busy.has(id) ? this.#runAt.get(id) : undefined;
    }

    inboxCount(id: ConversationId): number {
        return this.#inbox.get(id) ?? 0;
    }

    backgroundCount(id: ConversationId): number {
        return this.#background.get(id) ?? 0;
    }

    /** Whether a session (or any of its subagents) currently waits on a tool approval or an open waiting card. */
    waitingForPerson(id: ConversationId, user?: User): boolean {
        for (const approval of this.approvals.all()) {
            if (
                (!approval.ownerOnly || !user || user.role === "owner") &&
                this.rootOf(approval.conversationId) === id
            ) {
                return true;
            }
        }

        for (const conversation of this.#cards.keys()) {
            if (this.rootOf(conversation) === id) {
                return true;
            }
        }

        return false;
    }

    /** A subagent's name and stall record from the in-memory subagents index, in O(1) without reading storage. */
    subagentInfo(
        conversationId: ConversationId,
    ): { name: string; stall?: { since: number; told?: boolean } } | undefined {
        return this.#subagentMeta.get(conversationId);
    }

    /** Visible session ids in the same linked-session family as `source`, walked in O(team size). */
    linkedFamilyIds(source: ConversationId, user: User): number[] {
        const start = Number(source);
        const startMeta = this.#sessions[String(start)];

        if (startMeta === undefined || startMeta.pip !== undefined || !this.canSee(user, source)) {
            return [];
        }

        const visible = (id: number): boolean => {
            const key = String(id);
            const meta = this.#sessions[key];

            return (
                meta !== undefined &&
                meta.pip === undefined &&
                this.canSee(user, id as unknown as ConversationId)
            );
        };

        const found = new Set<number>([start]);
        const queue: number[] = [start];

        for (let at = 0; at < queue.length; at++) {
            const current = queue[at]!;
            const origin = this.#sessions[String(current)]?.linkedFrom?.id;

            if (origin !== undefined && !found.has(origin) && visible(origin)) {
                found.add(origin);
                queue.push(origin);
            }

            const children = this.#linkedChildren.get(current);

            if (children !== undefined) {
                for (const child of children) {
                    if (!found.has(child) && visible(child)) {
                        found.add(child);
                        queue.push(child);
                    }
                }
            }
        }

        return [...found];
    }

    #rebuildLinkedChildren(): void {
        this.#linkedChildren.clear();

        for (const [key, meta] of Object.entries(this.#sessions)) {
            if (meta.pip !== undefined || meta.linkedFrom === undefined) {
                continue;
            }

            const parent = meta.linkedFrom.id;
            let children = this.#linkedChildren.get(parent);

            if (children === undefined) {
                children = new Set<number>();
                this.#linkedChildren.set(parent, children);
            }

            children.add(Number(key));
        }
    }

    /** When an entry was written, read directly from `storage` during startup recovery without a commit. */
    async #storageEntryTime(
        storage: Storage,
        entry: EntryId | undefined,
    ): Promise<number | undefined> {
        if (entry === undefined) {
            return undefined;
        }

        const at = await storage.entry(entry, context).then(
            (record) => (record?.entry.model?.[0] as { timestamp?: number } | undefined)?.timestamp,
            () => undefined,
        );

        return typeof at === "number" && Number.isFinite(at) ? at : undefined;
    }

    /** When an entry was written, from its first model message; undefined when unknown. */
    async #entryTime(entry: EntryId | undefined): Promise<number | undefined> {
        if (entry === undefined) {
            return undefined;
        }

        const at = await this.harness
            .commit(
                async (tx) =>
                    ((await tx.entry(entry))?.model?.[0] as { timestamp?: number } | undefined)
                        ?.timestamp,
                context,
            )
            .catch(() => undefined);

        return typeof at === "number" && Number.isFinite(at) ? at : undefined;
    }

    #noteSubagents(id: ConversationId, doc: SubagentsValue | null | undefined): void {
        const previous = this.#subagents.get(id)?.agents;

        if (previous !== undefined) {
            for (const record of Object.values(previous)) {
                this.#subagentMeta.delete(record.conversationId);
            }
        }

        const agents = doc?.agents ?? {};

        for (const [name, record] of Object.entries(agents)) {
            this.#parents.set(record.conversationId, id);
            this.#subagentMeta.set(record.conversationId, {
                name,
                ...(record.stall === undefined ? {} : { stall: record.stall }),
            });
        }

        if (Object.keys(agents).length === 0) {
            this.#subagents.delete(id);
        } else {
            this.#subagents.set(id, { agents: { ...agents }, reporting: reportingOf(doc) });
        }

        for (const [name, { conversationId, askedAt, answeredAt }] of Object.entries(agents)) {
            const before = previous?.[name];

            if (askedAt !== undefined && askedAt !== before?.askedAt) {
                this.widgetLive.handoff(id, conversationId, "brief", askedAt);
            }

            if (answeredAt !== undefined && answeredAt !== before?.answeredAt) {
                this.widgetLive.handoff(conversationId, id, "report", answeredAt);
            }
        }
    }

    /**
     * Every subagent, by the session it works in (its parent's, or the session its parent's chain started from), as the
     * subagents board shows it: the subagents bar's view, with the session and the call it waits on, if any.
     */
    #subagentsBySession(user?: User): Map<string, SubagentEntry[]> {
        const asks = new Map<ConversationId, ApprovalRequest>();

        for (const approval of this.approvals.all()) {
            if (
                (!approval.ownerOnly || user?.role === "owner") &&
                !asks.has(approval.conversationId)
            ) {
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

        for (const [id, list] of this.#subagentsBySession(user)) {
            if (user && !this.canSee(user, Number(id) as unknown as ConversationId)) {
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
        if (room.clients.size === 0 && room.peekers.size === 0 && room.panes.size === 0) {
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

    /** Display only. Never publish a replacement as the shipped Plan hook in Freehand. */
    #clientExtensions(): string[] {
        const names = new Set(this.loader.extensionNames());

        if (!this.commands.planAvailable) {
            names.delete("pocket-plan");
        } else if (!this.freehand) {
            names.add("pocket-plan");
        }

        return this.webs.clientExtensions([
            ...names,
            ...(this.schedules.running ? ["pocket-schedules"] : []),
            ...(this.watches.running ? ["pocket-pr-watch"] : []),
        ]);
    }

    /**
     * The page and hello attest to the same cache scope. A full account normally sees every ordinary
     * session: stamp only its exceptions, not unrelated edits, roster details or the creation of a public
     * session. A scoped invite ignores the graph. A keyed stamp does not disclose even guessable IDs.
     */
    sessionUser(user: User) {
        const current = this.config.userById(user.id);

        if (!current) {
            return { ...helloUser(user), accessStamp: null };
        }

        const { id, role, sessions } = current;
        const denied =
            role !== "owner" && sessions === undefined && this.#sharing.restricted
                ? Object.keys(this.#sessions).filter(
                      (key) =>
                          !this.#sharing.allows(current, Number(key) as unknown as ConversationId),
                  )
                : [];
        const accessStamp = createHmac("sha256", this.config.ownerToken)
            .update("pocket-session-cache-v1:")
            .update(
                JSON.stringify([
                    id,
                    role,
                    sessions?.toSorted(),
                    denied,
                    [...this.#removed.keys()].sort(),
                ]),
            )
            .digest("base64url");

        return { ...helloUser(current), accessStamp };
    }

    async hello(user: User) {
        return {
            users: this.people(user),
            models: await this.modelList(),
            guard: await this.guardStatus(),
            server: {
                pocketVersion: pocketVersion(),
                supervised: this.supervised,
                startedAt: this.startedAt,
                // Tabs remember in which run they imported a browser module (`importedIn`, `extension-ui.js`).
                ...(user.role === "owner" && user.sessions === undefined
                    ? { boot: this.boot }
                    : {}),
                home: homedir(),
                defaultCwd: this.defaultCwd,
                extensions: this.#clientExtensions(),
                declaredCommands: this.loader.declaredCommands(),
                choices: this.#extensionChoices(user),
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
                // Workspace readers use the same bound as live tiles but get their own transcript deltas.
                panes: MAX_PEEKS,
                // And open widgets on the tab's own connection (`POST /api/widgets/open`, `widget` events).
                widgets: true,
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
                worktreesEnabled: this.config.worktreesEnabled,
                worktreeCleanupOnComplete: this.config.worktreeCleanupOnComplete,
                worktreeCleanupDelayHours: this.config.worktreeCleanupDelayHours,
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
                          // The first-run walkthrough: "pending" opens it; absent in a profile older than it.
                          ...(this.config.onboarding === undefined
                              ? {}
                              : { onboarding: this.config.onboarding }),
                      }
                    : {}),
                // This person may have a PiP, the assistant over every screen (`pip.ts`).
                pip: this.pip.available(user),
                // Tokens of context above which PiP compacts itself once idle; 0: only as sessions do.
                pipCompactAt: this.pipCompaction.compactAt,
                // Optional per-model auto-compaction thresholds for ordinary sessions (`provider/modelId` → tokens).
                modelAutoCompactAt: { ...this.config.modelAutoCompactAt },
                // The most hours a run waits for a provider's limit to clear; 0: it does not wait (`limit-gate.ts`).
                limitWaitHours: this.config.limitWaitHours,
                // The depth feature flags this run opened with (`depth-flags.ts`); the page carries the same ones. With
                // every flag off, none, as in 1.0.0-beta.3.
                ...(anyDepth(this.depth.flags) ? { depth: this.depth.flags } : {}),
            },
            // Read after the guard's wait, so a connecting device does not replace a live update with an older list.
            folderFavorites: await this.folderFavorites.list(user),
            workspaces: await this.workspaceNames.list(user),
            // Another device of theirs, or this one before a sign-out, has open widgets (`GET /api/widget-layouts`).
            widgetLayouts: await this.widgetLayouts.any(user),
            // Every theme folder, for Appearance and for the look this tab uses (`theme.js`).
            themes: this.themes.list(user.role === "owner"),
            // Read after every wait: a sharing change while attaching must not restore an old stamp.
            user: this.sessionUser(user),
        };
    }

    /**
     * The modules the owner turned on or off: an open list of switches reads itself again when they change, also for a
     * module that has no extension name or did not load. Others learn only of the two whose saved work stays in reach.
     */
    #extensionChoices(user: User) {
        const off = this.config.disabledExtensions;

        return user.role === "owner"
            ? { on: [...this.config.enabledExtensions], off: [...off] }
            : { off: off.filter((file) => file === "artifacts.ts" || file === "things.ts") };
    }

    #browserModules(user: User) {
        const infos = new Map(
            this.loader.list().map((each) => [each.file.replace(/\.ts$/, ""), each]),
        );

        return this.webs.clients(user).map((each) => {
            const info = infos.get(each.module);

            const activation = info && this.config.extensionActivations[info.file];

            return {
                ...each,
                tools: info?.extensions.flatMap((extension) => extension.tools) ?? [],
                // The app it belongs to (beta 5 design §2.7): its key, and its name for the person.
                ...(activation ? { app: appOf(activation.transformation) } : {}),
                // The owner's tabs say how the owner's drop-ins do in them (`browserSays`), for the agent that writes one.
                ...(user.role === "owner" && (info?.source === "drop-in" || each.edit !== undefined)
                    ? { reports: true }
                    : {}),
            };
        });
    }

    /** A tab's hello: what everyone gets, and the id of its own connection, which its peek lists name. */
    #helloFor(client: Client, hello: Awaited<ReturnType<PocketApp["hello"]>>) {
        return { ...hello, connection: client.connection };
    }

    #scheduleSessions(): void {
        this.widgetLive.changed();

        if (this.#closing !== undefined || this.#sessionsTimer !== undefined) {
            return;
        }

        this.#sessionsTimer = setTimeout(() => {
            this.#sessionsTimer = undefined;

            if (this.#closing !== undefined) {
                return;
            }

            const all = this.sessions();
            const allJson = JSON.stringify(all);
            const privateReview = this.approvals.all().some((review) => review.ownerOnly);
            let board: SubagentEntry[] | undefined;

            for (const client of this.#clients) {
                const scope = client.user.sessions;

                if (
                    scope === undefined &&
                    (!this.#sharing.restricted || client.user.role === "owner") &&
                    (!privateReview || client.user.role !== "owner")
                ) {
                    this.#sendSessions(client, all, allJson);
                } else {
                    // Scoped lists need their own metadata projection, not just a filter over the global list.
                    this.#sendSessions(client, this.sessions(client.user));
                }

                this.#sendPip(client);

                if (client.board === true) {
                    if (privateReview && client.user.role === "owner") {
                        this.#sendBoard(client, this.subagents(client.user));
                        continue;
                    }

                    board ??= this.subagents();
                    this.#sendBoard(
                        client,
                        scope === undefined && !this.#sharing.restricted
                            ? board
                            : board.filter((entry) =>
                                  this.canSee(client.user, entry.id as unknown as ConversationId),
                              ),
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

    #oldestAsks(user?: User): Map<string, SessionAsk> {
        const asks = new Map<string, SessionAsk>();

        for (const request of this.approvals.all()) {
            if (request.ownerOnly && user?.role !== "owner") {
                continue;
            }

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
                ...(request.customization === undefined ? {} : { customization: true as const }),
                at: request.createdAt,
                count: (kept?.count ?? 0) + 1,
            });
        }

        return asks;
    }

    /**
     * Fresh on-demand runtime facts line: boot time (minute precision), running build vs git HEAD
     * (`restart needed: yes/no`), and threshold-bucketed host load / active heavy jobs. Zero subprocesses; kept out
     * of the system prompt so volatile values never rewrite a reusable prompt prefix.
     */
    runtimeFacts(): string {
        const boot = new Date(this.startedAt).toISOString().slice(0, 16).replace("T", " ") + "Z";
        const currentHead = readGitHeadSync(this.#appRoot);
        const buildPart =
            this.#bootHead === undefined
                ? `build ${this.build.slice(0, 7)}`
                : `build ${this.#bootHead} (restart needed: ${currentHead !== undefined && currentHead !== this.#bootHead ? "yes" : "no"})`;
        const cores = Math.max(1, cpus().length);
        const load1 = loadavg()[0] ?? 0;
        const pressure = load1 > cores * 0.75 ? "high" : "normal";
        const heavy = this.background.activeHeavyTurns();
        const heavyPart = heavy > 0 ? `, heavy jobs active` : "";

        return `Runtime: up since ${boot}, ${buildPart}; host load ${pressure}${heavyPart}.`;
    }

    /** Schedule a debounced session-list broadcast (e.g. when a heavy job changes queued status). */
    scheduleSessions(): void {
        this.#scheduleSessions();
    }

    /** Schedule a room update for `id` when open (e.g. when linked-session reports become held or clear). */
    scheduleRoom(id: ConversationId): void {
        if (this.#closing !== undefined) {
            return;
        }

        void this.#rooms.get(id)?.then(
            (room) => room.schedule(),
            () => {},
        );
    }

    /** Whether `id` currently has any live background task tracked in memory. */
    hasRunningBackground(id: ConversationId): boolean {
        return (this.#background.get(id) ?? 0) > 0;
    }

    /** Set or clear a session's volatile `team step` status in memory without writing `SessionsDoc`. */
    setStep(id: ConversationId, step: SessionMeta["step"]): void {
        if (step === undefined) {
            this.#steps.delete(id);
        } else {
            this.#steps.set(id, step);
        }

        this.#scheduleSessions();
    }

    /** The session list, with who is in each session and its newest chat message. Scoped people see only theirs. */
    sessions(user?: User) {
        // The oldest card Pi waits on in each session, its subagents' included: it needs a person, as an approval does.
        const cards = new Map<string, { title: string; at: number; conversationId: number }>();

        for (const [conversation, card] of this.#cards) {
            const session = String(this.rootOf(conversation));
            const kept = cards.get(session);

            if (kept === undefined || card.at < kept.at) {
                cards.set(session, { ...card, conversationId: Number(conversation) });
            }
        }

        const people = new Map<string, Map<string, string>>();
        const subagents = this.#subagentsBySession(user);
        const asks = this.#oldestAsks(user);
        const spentBySession = this.spend.spentBySession();
        const teams = this.freehand
            ? undefined
            : (this.webs.serviceOf("cap:agent-teams") as AgentTeams | undefined);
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
                    (!user || this.canSee(user, Number(id) as unknown as ConversationId)),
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
                const backgroundQueued =
                    background !== undefined && background > 0
                        ? this.background.queuedCount(Number(id) as unknown as ConversationId)
                        : 0;
                const spent = spentBySession.get(Number(id) as unknown as ConversationId) ?? 0;
                const failure = this.#failed.get(Number(id) as unknown as ConversationId);
                const failedAgents = failedSubagents(subagents.get(id) ?? []);
                const ask = asks.get(id);
                const card = cards.get(id);
                const runAt = busy
                    ? this.#runAt.get(Number(id) as unknown as ConversationId)
                    : undefined;
                const stopped = this.runStop(Number(id) as unknown as ConversationId);
                const queued = this.#inbox.get(Number(id) as unknown as ConversationId);
                const step = this.#steps.get(Number(id) as unknown as ConversationId);
                // Which of Pi's sessions it continues is the owner's to know (the Pi sessions sheet), not the list's.
                const { fromPi: _fromPi, linkedFrom, step: _step, forkedFrom, ...shown } = meta;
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
                    ...this.#forkOrigin(forkedFrom, user),
                    ...linkage,
                    ...(teams?.strictDelegation?.(Number(id)) ? { strictDelegation: true } : {}),
                    ...(step === undefined ? {} : { step }),
                    busy,
                    waiting: ask !== undefined || card !== undefined,
                    ...(card === undefined ? {} : { card }),
                    ...(runAt === undefined ? {} : { runAt }),
                    ...(stopped === undefined ? {} : { stopped }),
                    ...(queued === undefined ? {} : { queued }),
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
                    ...(this.workerPrograms.stuck.has(Number(id) as unknown as ConversationId) ||
                    subagents.get(id)?.some((each) => each.busy)
                        ? { stillRuns: true }
                        : {}),
                    ...(backgroundQueued > 0 ? { backgroundQueued } : {}),
                    ...(spent >= 0.01 ? { spend: Math.round(spent * 100) / 100 } : {}),
                };
            })
            .sort((a, b) => b.updatedAt - a.updatedAt);
    }

    /**
     * Each session and subagent as it is now, for widgets that people allowed to read them: `widget-live.ts` decides who
     * gets what of it. From memory only.
     */
    liveRows(): LiveRow[] {
        const asks = new Map<ConversationId, "all" | "owner">();

        for (const { conversationId, ownerOnly } of this.approvals.all()) {
            if (asks.get(conversationId) !== "all") {
                asks.set(conversationId, ownerOnly ? "owner" : "all");
            }
        }

        for (const conversation of this.#cards.keys()) {
            asks.set(conversation, "all");
        }

        const limited = new Set(this.limits.waits().map((wait) => wait.conversationId));

        const facts = (id: ConversationId, failed: boolean, stopped: boolean) => {
            const ask = asks.get(id);
            const model = this.#agents.get(id)?.model?.modelId;
            const state: LiveRow["state"] = this.#busy.has(id)
                ? limited.has(Number(id))
                    ? "waiting"
                    : "working"
                : stopped
                  ? "stopped"
                  : failed
                    ? "failed"
                    : "idle";

            return {
                id,
                state,
                ...(ask === undefined ? {} : { ask }),
                ...(model === undefined ? {} : { model }),
            };
        };

        const rows: LiveRow[] = Object.entries(this.#sessions).map(([key, meta]) => {
            const id = Number(key) as unknown as ConversationId;

            return {
                ...facts(id, this.#failed.has(id), this.#stopped.has(id)),
                kind: "session",
                ...(meta.linkedFrom === undefined
                    ? {}
                    : { linkedFrom: meta.linkedFrom.id as unknown as ConversationId }),
                title: meta.title ?? "",
                archived: meta.archived === true,
                createdAt: meta.createdAt,
                updatedAt: meta.updatedAt,
            };
        });

        for (const [parentId, { agents }] of this.#subagents) {
            const archived = this.#sessions[String(this.rootOf(parentId))]?.archived === true;

            for (const [name, record] of Object.entries(agents)) {
                const { askedAt, answeredAt, conversationId } = record;

                rows.push({
                    ...facts(
                        conversationId,
                        record.failed === true,
                        record.stoppedBy !== undefined,
                    ),
                    kind: "subagent",
                    parentId,
                    title: name,
                    archived,
                    ...(askedAt === undefined
                        ? {}
                        : { updatedAt: Math.max(askedAt, answeredAt ?? 0) }),
                });
            }
        }

        return rows;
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

    /** Why the session's last run was stopped, while it is idle after it, when Pi Pocket knows. */
    runStop(id: ConversationId): RunStop | undefined {
        return this.#busy.has(id) ? undefined : this.#stopped.get(id);
    }

    /**
     * Record why session `id`'s run stops, before it is stopped: its end says so to extensions (`run.ended`), and to its
     * lead. Only while a run goes (and its task is `task`, when given), and only for a session.
     */
    async noteStop(
        id: ConversationId,
        stop: Omit<RunStop, "at">,
        task?: NonNullable<LiveState["run"]>["taskId"],
    ): Promise<void> {
        if (this.#sessions[String(id)] === undefined) {
            return;
        }

        await this.harness.commit(async (tx) => {
            const run = (await tx.doc(LiveDoc, id)).run;

            if (run !== undefined && (task === undefined || run.taskId === task)) {
                const record = await tx.doc(RunFailureDoc, id);

                record.stop = { ...stop, at: this.now() };

                if (stop.by === "lead") {
                    const inputs: number[] = [];

                    for (const subId of run.inputs) {
                        const entry = (await tx.submission(subId))?.entry;

                        if (entry !== undefined) {
                            inputs.push(Number(entry));
                        }
                    }

                    if (inputs.length > 0) {
                        const kept = new Set(record.suppressed ?? []);

                        for (const entry of inputs) {
                            kept.add(entry);
                        }

                        record.suppressed = [...kept].slice(-20);
                    }
                }
            }
        }, context);
    }

    async classifyRunOutcome(id: ConversationId, answerId: number, answer: string) {
        return classifyRunOutcome(this, id, answerId, answer);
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

        this.things.revalidateAll();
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

    /** Internal read-only reference to the official Durable `Storage` handle (for `findLatestHeadMarker` / `entry`). */
    durableStorage(): Storage | undefined {
        return this.#storage;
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

    /** The last run end of a conversation since this server started: its time, and the submissions it settled. */
    endedBy(id: ConversationId): { at: number; settled: ReadonlySet<number> } | undefined {
        return this.#endedBy.get(id);
    }

    /**
     * The failure line a session should show after a restart. A run still going clears a line a crash left behind. An
     * idle session takes the line of its run's newest settled input, which the run's own commit stored, and writes a line
     * that disagrees back. Undefined when there is nothing to show.
     */
    async #failureOf(
        storage: Storage,
        id: ConversationId,
        live: { run?: { taskId: unknown } } | null | undefined,
    ): Promise<string | undefined> {
        const failure = await this.harness.snapshot(RunFailureDoc, id, context);
        const stored = failure?.text;
        const stop = failure?.stop;

        if (live?.run !== undefined) {
            // A stop that a crash cut off (an Interrupt's) still holds: the recovered task stops the run.
            if (stop !== undefined) {
                this.#stopping.set(id, stop);
            }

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
        // Why it stopped holds only when its last run was stopped, after that run took its input: a crash may have kept
        // the cause of an earlier run.
        const taken =
            stop === undefined || record?.entry === undefined
                ? undefined
                : await this.#storageEntryTime(storage, record.entry);

        if (
            stop !== undefined &&
            record?.status === "unanswered" &&
            record.reason === "aborted" &&
            stop.at >= (taken ?? 0)
        ) {
            this.#stopping.set(id, stop);
            this.#stopped.set(id, stop);
        }

        if (text !== stored) {
            this.#storeRunFailure(id, text);
        }

        return text;
    }

    /**
     * Keep or clear a session's failure line, so the next process still knows. With `startedAt`, a run started then:
     * also clear a stop cause recorded before it. A listener may not commit.
     */
    #storeRunFailure(id: ConversationId, text: string | undefined, startedAt?: number): void {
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

                    if (
                        startedAt !== undefined &&
                        record.stop !== undefined &&
                        record.stop.at < startedAt
                    ) {
                        delete record.stop;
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

    /** Lists and room updates use the same source check. Internal callers can request the unfiltered metadata. */
    #forkOrigin(forkedFrom: SessionMeta["forkedFrom"], user?: User) {
        return forkedFrom &&
            (!user || this.canSee(user, forkedFrom.id as unknown as ConversationId))
            ? { forkedFrom }
            : {};
    }

    conversationInfo(room: Room, user?: User) {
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
            ...this.#forkOrigin(forkedFrom, user),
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
            ...(meta?.worktreeReleased === undefined
                ? {}
                : {
                      worktreeReleased: {
                          branch: meta.worktreeReleased.branch,
                          at: meta.worktreeReleased.at,
                          state: meta.worktreeReleased.state,
                          ...(meta.worktreeReleased.branchWork === undefined
                              ? {}
                              : { branchWork: meta.worktreeReleased.branchWork }),
                          ...(meta.worktreeReleased.saved === undefined
                              ? {}
                              : { saved: [...meta.worktreeReleased.saved] }),
                      },
                  }),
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
     * call their own message led to; the owner always can. Anyone who can steer can deny a call unless it is owner-only.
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

        if (request.ownerOnly === true && user.role !== "owner") {
            return "Only the owner can allow this call.";
        }

        // A drop-in runs with the owner's rights: only the owner's own request, with nobody else's since, turns one on.
        if (
            request.customization !== undefined &&
            (request.requestedBy !== user.id ||
                this.attribution.requesterOf(request.conversationId) !== user.id)
        ) {
            return "This change was not asked for by you, or someone else wrote here since. Ask Pi for it again.";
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
        /** `Customizations.allow` checked it, and turned the drop-in on. */
        turnedOn = false,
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

        if (!allow && request.ownerOnly && current.role !== "owner") {
            throw new HttpError(403, "Only the owner can decline this call.");
        }

        // A plain Allow (from a notification, an embedder, or an older page) never turns code on.
        if (allow && request.customization !== undefined && !turnedOn) {
            throw new HttpError(
                409,
                request.customization.disable
                    ? "Open the session in Pi Pocket to review what turns off."
                    : "Open the session in Pi Pocket to turn this on.",
            );
        }

        const refused = allow && !turnedOn ? this.cannotAllow(current, request) : undefined;

        if (refused !== undefined) {
            throw new HttpError(403, refused);
        }

        // An older choice card must not approve a replacement that reuses the same tool call id.
        if (
            allow &&
            !request.form &&
            !request.choice &&
            values &&
            typeof values === "object" &&
            "choiceId" in values
        ) {
            throw new HttpError(409, "That approval card has changed. Open the current card.");
        }

        const choice = allow && request.choice ? approvedChoice(request.choice, values) : undefined;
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
                ...(request.ownerOnly === true ? { userId: current.id } : {}),
                ...(given === undefined ? {} : { values: given }),
                ...(choice === undefined ? {} : { choice }),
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
                        ...(request.ownerOnly ? { ownerOnly: true as const } : {}),
                        ...(request.form === undefined ? {} : { ask: true as const }),
                    };
                }, context)
                .catch((error: unknown) => this.#log(`decision not recorded: ${describe(error)}`));
        }

        // Activity is shared chat, including notices to everyone else in the room.
        if (request.ownerOnly) {
            return true;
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
        const revoked = new Set(this.attribution.revokedRuns(this.#busy, personId));
        const who = personId === undefined ? undefined : this.config.userById(personId)?.name;
        const stops = [...this.#busy]
            .filter(([, task]) => revoked.has(task))
            .map(async ([id, task]) => {
                // The stop's reason goes first, as it is kept only while the run goes; the abort follows at once, not
                // after that commit, so a call that the run starts meanwhile does not run for a person who lost access.
                const noted = this.noteStop(
                    id,
                    { by: "access", ...(who === undefined ? {} : { who }) },
                    task,
                );

                await Promise.all([noted, this.harness.abortTask(task, context)]);
            });

        await Promise.all([queues, this.surfacePending.cancelRevoked(personId), ...stops]);
    }

    #accessChanged(personId: string): Promise<void> {
        const denied = [...this.#agents.keys()].filter(
            (id) => this.steeringUser(id, personId) === undefined,
        );

        for (const id of denied) {
            this.linkedSessions.ownerApprovals.invalidate(id, personId);
        }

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

            this.#recheckTab(client, updated);
            // Do not wait for the asynchronous hello before marking saves with the new scope.
            client.send("session-access", this.sessionUser(updated));
            this.recordWatch.revalidate(client);
        }

        this.things.revalidateAll();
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

        this.things.revalidateAll();

        removeAvatar(this.dataDir, userId);
        this.pushStore?.removeUser(userId);
        this.seen.forget(userId);
        const forgotten = this.workspaceNames
            .forget(userId)
            .catch((error: unknown) =>
                this.log(`Cannot delete a removed person's workspaces: ${describe(error)}`),
            );

        void this.widgetLive
            .forgetPerson(userId)
            .catch((error: unknown) =>
                this.log(`Cannot delete what a removed person allowed: ${describe(error)}`),
            );
        void this.widgetLayouts
            .forget(userId)
            .catch((error: unknown) =>
                this.log(`Cannot delete a removed person's widget layouts: ${describe(error)}`),
            );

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

        return Promise.all([cleanup, forgotten]).then(() => {});
    }

    #recheckTab(client: Client, updated: User, before?: SessionSharing) {
        const id = client.conversationId;

        if (id !== undefined && !this.canSee(updated, id)) {
            this.#evict(client, "This session is no longer shared with you.");
        } else if (id !== undefined) {
            // A fork can stay open under an independent grant while its source becomes private.
            const source = this.#sessions[String(id)]?.forkedFrom?.id as unknown as
                ConversationId | undefined;

            if (
                source !== undefined &&
                (!before ||
                    (updated.sessions === undefined &&
                        before.allows(updated, source) !== this.#sharing.allows(updated, source)))
            ) {
                this.scheduleRoom(id);
            }
        }

        this.paneWatch.revalidate(client);

        for (const id of client.peeks ?? []) {
            if (!this.canSee(updated, id)) {
                client.peeks?.delete(id);
                this.#unpeek(client, id);
            }
        }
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

    // ─── Artifacts (`app/artifact-reads.ts`) ────────────────────────────────

    artifactOverview(user: User): Promise<ArtifactOverviewEntry[]> {
        return artifactOverview(this, this.#sessions, user);
    }

    artifactBody(id: ConversationId, artifact: string, version?: number) {
        return artifactBody(this, id, artifact, version);
    }

    artifactAsset(id: ConversationId, artifact: string, version: number, name: string) {
        return artifactAsset(this, id, artifact, version, name);
    }

    artifactBundle(id: ConversationId, artifact: string, version?: number) {
        return artifactBundle(this, id, artifact, version);
    }

    /**
     * Follow the links of each folder a session works in, or has as its worktree, so that `inWorktree` can answer at
     * once: before anything that removes a worktree or moves a session.
     */
    async lookAtFolders(...more: string[]): Promise<void> {
        const removed = (await this.harness.snapshot(DeletedDoc, context))?.items ?? {};
        const paths: (string | undefined)[] = [
            ...more,
            ...this.shell.activeCwds(),
            ...Object.values(removed).map((each) => each.worktree?.path),
        ];

        for (const meta of Object.values(this.#sessions)) {
            paths.push(meta?.cwd, meta?.worktree?.path);

            for (const tree of [meta?.worktree, meta?.worktreeReleased]) {
                paths.push(tree?.gitDir, tree?.source);

                if (tree?.source !== undefined) {
                    paths.push(dirname(tree.source));
                }
            }
        }

        for (const agent of this.#agents.values()) {
            paths.push(agent?.cwd);
        }

        await lookAtPaths(paths.filter((path) => path !== undefined));
    }

    /** At start: finish what a stop cut off. Not waited for when the disk of a worktree does not answer. */
    async #recoverWorktrees(): Promise<void> {
        const trees = Object.values(this.#sessions).flatMap((meta) => meta?.worktree ?? []);
        const answered = await within(
            Promise.all([
                this.managedStorage.look(),
                lookAtPaths(trees.flatMap(({ path, source }) => [path, source])),
            ]),
            START_LOOK_MS,
        );
        const done = (async () => {
            // A worktree that a stop left half made goes first: a session's removed worktree must not look half made.
            await this.commands
                .recoverWorktrees()
                .catch((error: unknown) =>
                    this.#log(`Worktrees could not be recovered: ${describe(error)}`),
                );
            await this.commands
                .finishWorktreeRemovals()
                .catch((error: unknown) =>
                    this.#log(`Worktree removals could not go on: ${describe(error)}`),
                );
        })();

        if (answered) {
            // A Remove worktree that a stop cut off goes on before any work can start in the folder that is gone.
            await done;
        } else {
            this.#log("The disk of a worktree does not answer. The start does not wait for it.");
        }
    }

    /** The folder a conversation works in. */
    cwdOf(id: ConversationId): string {
        return this.#agents.get(id)?.cwd ?? this.#sessions[String(id)]?.cwd ?? this.defaultCwd;
    }

    /** Read Pi's settings again: the global ones, and over them those of the default folder, as Pi does there. */
    async reloadSettings(limitMs = Infinity): Promise<void> {
        const file = join(this.defaultCwd, ".pi", "settings.json");
        const read = folders
            .read(this.defaultCwd, "text", file)
            // While that folder does not answer, the last ones count.
            .catch(() => this.#projectSettings);

        if (limitMs === Infinity || (await within(read, limitMs))) {
            this.#projectSettings = await read;
        } else {
            void read.then(() => this.reloadSettings()).catch(() => {});
        }

        await this.settings.reload();

        if (this.#projectSettings === undefined) {
            return;
        }

        try {
            const own: unknown = JSON.parse(this.#projectSettings);

            if (own !== null && typeof own === "object" && !Array.isArray(own)) {
                this.settings.applyOverrides(own);
            }
        } catch {
            // As Pi does with a file that is no JSON: the global settings count alone.
        }
    }

    #projectSettings: string | undefined;

    /** The sessions that wait for a folder that does not answer (`folder-waits.ts`). */
    readonly folderWaits = new FolderWaits((id) => this.scheduleRoom(id));

    /** Pi's skills, prompt templates, and project trust (`app/skills-context.ts`). */
    readonly #skillsContext = new SkillsContext(this, () => this.#home);

    skills(cwd: string): Skill[] {
        return this.#skillsContext.skills(cwd);
    }

    projectPrompt(id: ConversationId, cwd: string, signal: AbortSignal | undefined) {
        return this.#skillsContext.prompt(id, cwd, signal);
    }

    projectTrust(id: ConversationId, user: User): Promise<ProjectTrust> {
        return this.#skillsContext.projectTrust(id, user);
    }

    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): Promise<ProjectTrust> {
        return this.#skillsContext.setProjectTrust(id, user, choice);
    }

    skillCommands(id: ConversationId): Promise<SkillCommand[]> {
        return this.#skillsContext.skillCommands(id);
    }

    promptTemplates(id: ConversationId): Promise<PromptTemplate[]> {
        return this.#skillsContext.promptTemplates(id);
    }

    // ─── Extensions and owner settings (`app/owner-settings.ts`) ─────────────

    /** Only a successfully installed module changes the harness. */
    get freehand(): boolean {
        return this.#registry?.snapshot().extension("pocket-freehand") !== undefined;
    }

    /**
     * Whether Lancet Guard's module is on here, or another that offers the capability `guard`; Pi's own setting may still
     * turn the guard off. A module's word only adds checks: none can say that the guard is off.
     */
    guardOn(): boolean {
        return this.loader.enabled(GUARD_FILE) || this.webs.provider("cap:guard") !== undefined;
    }

    /** Whether the owner has Lancet Guard off, here or in Pi's own setting. One that is on but not ready, or missing, is not off. */
    guardOff(): boolean {
        const chosenOff =
            this.config.extensionChoice(GUARD_FILE) !== true &&
            this.webs.provider("cap:guard") === undefined;

        return chosenOff || this.guard.switchedOff;
    }

    guardStatus(): Promise<GuardStatus> {
        return guardStatus(this);
    }

    extensions(
        user: User,
    ): Promise<{ modules: ExtensionInfo[]; guard: GuardStatus; dropIns?: string }> {
        return extensions(this, user);
    }

    setExtensionEnabled(
        user: User,
        file: string,
        enabled: boolean,
        source?: "customization",
        activation?: ExtensionActivation,
    ): Promise<void> {
        return setExtensionEnabled(this, this.#owner, user, file, enabled, source, activation);
    }

    /** After a drop-in went on with its first staged version (`customizations.ts`). */
    extensionTurnedOn(user: User, file: string): Promise<void> {
        return extensionTurnedOn(this, this.#owner, user, file);
    }

    /** After the version of a built-in module changed: its secrets, and what each tab loads. */
    async moduleChanged(): Promise<void> {
        this.secrets.sync();
        await this.#refreshClients();
    }

    /** `card`: the digest of the files that the owner's card showed, for a direct save that waited for it. */
    reloadExtension(file: string, card?: string): Promise<void> {
        return reloadExtension(this, this.#owner, file, card);
    }

    setupGuardModel(user: User): Promise<void> {
        return setupGuardModel(this, this.#owner, user);
    }

    setApprovalRule(user: User, rule: unknown): Promise<void> {
        return setApprovalRule(this, this.#owner, user, rule);
    }

    setOnboarding(user: User, status: unknown): Promise<void> {
        return setOnboarding(this, this.#owner, user, status);
    }

    setWorktreesEnabled(user: User, enabled: unknown): Promise<void> {
        return setWorktreesEnabled(this, this.#owner, user, enabled);
    }

    setWorktreeCleanupOnComplete(user: User, enabled: unknown): Promise<void> {
        return setWorktreeCleanupOnComplete(this, this.#owner, user, enabled);
    }

    setWorktreeCleanupDelayHours(user: User, hours: unknown): Promise<void> {
        return setWorktreeCleanupDelayHours(this, this.#owner, user, hours);
    }

    requireWorktreesEnabled(): void {
        if (!this.config.worktreesEnabled) {
            throw new HttpError(403, WORKTREES_DISABLED_MESSAGE);
        }
    }

    releasedWorktreeMessage(id: ConversationId): string | undefined {
        const root = this.rootOf(id);
        const released = this.sessionMeta(root)?.worktreeReleased;

        if (released === undefined) {
            return undefined;
        }

        return releasedMessage(released);
    }

    requireWorktreeNotReleased(id: ConversationId): void {
        const message = this.releasedWorktreeMessage(id);

        if (message !== undefined) {
            throw new HttpError(409, message);
        }
    }

    /** Transaction-scoped fail-closed guard against races between execution admission and completion release. */
    async requireWorktreeNotReleasedInTx(
        tx: Tx,
        id: ConversationId,
        options: { keepRelease?: boolean } = {},
    ): Promise<void> {
        const root = this.rootOf(id);
        const meta = (await tx.doc(SessionsDoc)).items[String(root)];
        const released = meta?.worktreeReleased;

        if (released !== undefined) {
            throw new HttpError(409, releasedMessage(released));
        }

        // Admitting any new execution durably revokes any pending completion-release handoff.
        if (meta?.worktreeReleaseHandoff !== undefined && options.keepRelease !== true) {
            delete meta.worktreeReleaseHandoff;
        }
    }

    setLimitWaitHours(user: User, hours: unknown): Promise<void> {
        return setLimitWaitHours(this, this.#owner, user, hours);
    }

    extensionSettings(user: User, module: string) {
        return extensionSettings(this, user, module);
    }

    extensionPreferences(user: User, module: string, change?: unknown) {
        return extensionPreferences(this, user, module, change);
    }

    setExtensionSettings(user: User, module: string, change: unknown) {
        return setExtensionSettings(this, user, module, change);
    }

    setPipCompactAt(user: User, tokens: unknown): Promise<void> {
        return setPipCompactAt(this, this.#owner, user, tokens);
    }

    setModelAutoCompactAt(
        user: User,
        model: unknown,
        tokens: unknown,
    ): Promise<Readonly<Record<string, number>>> {
        return setModelAutoCompactAt(this, this.#owner, user, model, tokens);
    }

    setThemeDefault(user: User, choice: unknown): Promise<void> {
        return setThemeDefault(this, this.#owner, user, choice);
    }

    #themeDefaultStillHere(): Promise<void> {
        return themeDefaultStillHere(this, this.#owner);
    }

    setDefaultModel(user: User, choice: unknown): Promise<void> {
        return setDefaultModel(this, this.#owner, user, choice);
    }

    /**
     * Whether a provider's sign-in expired and needs a person to sign in again: the model menu and a session's model chip
     * mark its models, and subagents on another model are refused them (`resolveModel`). A session's own run still tries.
     */
    readonly signInNeeded = (provider: string): boolean =>
        this.providers.needsSignIn(provider) !== undefined;

    setSubagentModels(user: User, models: unknown): Promise<void> {
        return setSubagentModels(this, this.#owner, user, models);
    }

    localClassifierStatus(user: User): LocalClassifierStatus {
        return localClassifierStatus(this, user);
    }

    setupLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        return setupLocalClassifier(this, this.#owner, user);
    }

    removeLocalClassifier(user: User): Promise<LocalClassifierStatus> {
        return removeLocalClassifier(this, this.#owner, user);
    }

    classifierModels(user: User): { spec: string; name: string; provider: string }[] {
        return classifierModels(this, user);
    }

    setClassifierModel(user: User, spec: unknown): Promise<void> {
        return setClassifierModel(this, this.#owner, user, spec);
    }

    allowSubagentModel(user: User, model: unknown, allowed: unknown): Promise<readonly string[]> {
        return allowSubagentModel(this, this.#owner, user, model, allowed);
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

    /** The browser is on while a module that is on offers it (`web.provide` with the capability `browser`). */
    browserOn(): boolean {
        return this.webs.provider("cap:browser") !== undefined;
    }

    /** Whether a module that is on installs this durable task. */
    installsTask(task: AnyTask): boolean {
        return this.#registry?.snapshot().task(task.definition.name) === task;
    }

    #browserEvent(conversationId: ConversationId, state: BrowserState) {
        return { conversationId: Number(conversationId), ...state };
    }

    /**
     * Resume the harness at `at`, its earliest sleep not yet due. The delay is counted on the monotonic clock, so a
     * clock jump makes it wrong: `#watchClock` arms it again.
     */
    #armWake(at: number | undefined): void {
        clearTimeout(this.#wakeTimer);
        this.#wakeTimer = undefined;
        this.#wakeAt = at;

        // The harness calls `onWake` from its open on: startup's work (revoked people, secrets, PiP) comes before any
        // sleep runs, and startup's own resume arms the wake.
        if (at === undefined || this.#closing !== undefined || !this.#resumed) {
            return;
        }

        // A delay longer than a timer holds is waited for in steps.
        const delay = Math.min(Math.max(0, at - this.now()), 2_147_483_647);

        this.#wakeTimer = setTimeout(() => {
            this.#wakeTimer = undefined;

            if (this.now() < at) {
                this.#armWake(at);

                return;
            }

            this.#resumeHarness();
        }, delay);
    }

    #resumeHarness(): void {
        if (this.#closing !== undefined || !this.#resumed) {
            return;
        }

        try {
            this.harness.resume();
        } catch (error) {
            this.#log(`Sleeping work could not be resumed: ${describe(error)}`);
        }
    }

    /**
     * Wake durable work whose time came while the machine slept, and keep the wake for the rest on time. Timers run on
     * the monotonic clock, which stops during a suspend on Linux: a sleep's timer fires that much later than its
     * wall-clock time, so a scheduled message due during or after a night's suspend would wait for hours. When the
     * clock moved further than the timers did, the harness looks again for sleeps that are due, and the wake for the
     * next one is armed again from the clock. On macOS and Windows the monotonic clock goes on in a suspend, but a
     * wait for events does not: this check, every 30 seconds, also ends such a wait.
     */
    #watchClock(): void {
        let wall = this.now();
        let monotonic = performance.now();

        this.#clockTimer = setInterval(() => {
            const jumped = this.now() - wall - (performance.now() - monotonic) > 1_000;

            wall = this.now();
            monotonic = performance.now();

            if (jumped) {
                this.#armWake(this.#wakeAt);
                this.#resumeHarness();
                this.sessionCleanup.autoWorktreeCleanup.rescheduleCompletionReleases();
            }
        }, this.#clockCheckMs);
        this.#clockTimer.unref();
    }

    // ─── Shutdown ───────────────────────────────────────────────────────────

    close(): Promise<void> {
        this.#closing ??= (async () => {
            this.customizations.close();
            // First, while everything still works: stop automatic housekeeping and let in-flight worktree
            // removals finish their commits. Not for long: the rest must close too, and the next start finishes
            // any removal cut off after git.
            let removalsLimit: NodeJS.Timeout | undefined;

            await Promise.race([
                Promise.allSettled([this.sessionCleanup.close(), this.commands.removalsSettled()]),
                new Promise<void>((resolve) => {
                    removalsLimit = setTimeout(resolve, CLEANUP_LIMIT_MS);
                }),
            ]);
            clearTimeout(removalsLimit);
            clearTimeout(this.#sessionsTimer);
            clearTimeout(this.#usageTimer);
            clearTimeout(this.#pipTuneTimer);
            clearTimeout(this.#moveUpTimer);
            this.#pendingMoveUp.clear();
            clearInterval(this.#seenPruneTimer);
            clearInterval(this.#clockTimer);
            clearTimeout(this.#wakeTimer);
            this.#stopWebWatch?.();
            this.alerts.close();
            this.assistantTurns.close();
            this.surfacePending.close();
            this.themes.close();
            await this.cacheKeeper.close();
            this.spend.close();
            this.limits.close();
            this.background.close();
            this.#unsetComponents?.();
            this.thingHub.closeAll();
            this.widgetLive.close();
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
            // After the modules' cleanups, before the storage closes.
            await Promise.allSettled(
                [
                    this.depth.ownedStores,
                    this.depth.agentFacets,
                    this.depth.depBuilder,
                    this.depth.knots,
                    this.data,
                ].map((service) => service?.close()),
            );
            let storageClosed = false;

            try {
                // Persist any dirty compact recall control checkpoints before closing storage.
                if (this.harness !== undefined && this.transcriptRecall.enabled()) {
                    let flushLimit: NodeJS.Timeout | undefined;

                    await Promise.race([
                        this.transcriptRecall.flushDirty().catch(() => {}),
                        new Promise<void>((resolve) => {
                            flushLimit = setTimeout(resolve, 1_500);
                        }),
                    ]);
                    clearTimeout(flushLimit);
                }

                // Close writes no outcome: running work resumes when the next process opens the storage.
                if (this.harness !== undefined) {
                    await this.harness.close(context);
                } else {
                    await this.#openingStorage?.close(context);
                }

                // Unsubscribe commit & run-end listeners only after storage stops accepting commits so no late
                // commit during shutdown slips through unobserved.
                this.#unsubscribeCommits?.();
                this.#unsubscribeRunEnds?.();
                storageClosed = true;

                await this.agentProcesses.close();
            } finally {
                await this.modelProviders.close();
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

        return inAgentProcess(createCodingTools({ images: await createNodePhotonImages() }));
    } catch (error) {
        log(`read cannot shrink images, Photon is missing: ${describe(error)}`);

        return inAgentProcess(CodingTools);
    }
}

/**
 * An app as the browser names it: its full key (`name#hash`, `extensionActivations`) and its name for the person, the
 * name part of the key, which is the manifest's `app` name (or the module's) that made it.
 */
function appOf(key: string): { key: string; title: string } {
    const at = key.lastIndexOf("#");

    return { key, title: at > 0 ? key.slice(0, at) : key };
}
