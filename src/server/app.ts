/**
 * The Pi Pocket server core: one durable Harness over one SQLite file, shared by every session, every subagent, and
 * every connected browser. Browsers attach to a conversation's committed view; nothing a browser sees exists only in
 * memory, except who is connected, who is typing, and which tool calls wait for approval.
 *
 * What people ask of Pi lives in `commands.ts`, the people's side of a session in `collab.ts`, push notifications in
 * `alerts.ts`, provider sign-ins in `providers.ts`, and each conversation's shared live view in `room.ts`.
 */
import { type ManagedFolderProof, ManagedStorage } from "./managed-storage.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, homedir, hostname, loadavg } from "node:os";
import { basename, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
    getAgentDir,
    ModelRuntime,
    resolveModelScopeWithDiagnostics,
    type ProviderConfig,
    SettingsManager,
    type Skill,
} from "@earendil-works/pi-coding-agent";
import type { TelemetryContext, TelemetrySpan } from "@earendil-works/pi-telemetry";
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
    type EntryId,
    GenerationTask,
    hook,
    hookTask,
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
    type TaskId,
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
import { AssistantTurns } from "./assistant-turns.ts";
import type {
    PeerSandboxAvailability,
    PeerSandboxProvisioner,
} from "./extensions/gondolin/peer-sandbox.ts";
import { createPeerIngress } from "./http/peer-routes.ts";
import {
    type ActiveDirectListenerEndpoint,
    assertPeerModelAllowed,
    assertPeerOriginNoWorkspace,
    createAppReportSourceAdapter,
    createNodePeerTransport,
    createPeerPrincipal,
    createPeerQueueTask,
    createPeerSteerTask,
    createPeerWorkerFollowTask,
    evaluatePeerIncomingOperationAccess,
    isPeerPrincipalId,
    looksLikePeerAddress,
    PEER_PRINCIPAL_PREFIX,
    PeerAuditLog,
    type PeerAuditRecord,
    PeerClient,
    PeerDirectListenerManager,
    type PeerDirectListenerOptions,
    PeerApprovalsBridge,
    PeerEventFeed,
    type PeerId,
    peerIdsEqual,
    arePeerLimitsTightened,
    type PeerLifecycleEvent,
    PeerMutationDelivery,
    PeerTransferDestination,
    type PeerPrincipal,
    peerPrincipalId,
    PeerProtocolError,
    DEFAULT_LOCAL_PEER_CAPABILITIES,
    isPeerOwnedSandboxCwd,
    PEER_CAPABILITY_SANDBOX_ONLY_V1,
    PEER_CAPABILITY_WORKTREE_V1,
    type PeerPublicIdentity,
    inspectAncestryPeerOrigin,
    PeerAgentReadService,
    PeerAgentSessionsService,
    type PeerAgentSessionsLimits,
    type PeerQueueLimits,
    type PeerQueueTask,
    type PeerSteerTask,
    type PeerRelayLimits,
    PeerRunOutcomesJournal,
    type PeerRunOutcomesOptions,
    PeerReportsInbox,
    PeerReportSender,
    type PeerReportSenderOptions,
    PeerService,
    type PeerServiceTimer,
    type PeerSessionSubject,
    type PeerTransport,
    type PeerWorkerFollowOptions,
    type PeerWorkerFollowTask,
    type DefaultPeerEndpoint,
    type DefaultPeerFolderResult,
    type DefaultPeerModelPolicy,
    deriveDefaultPeerFolder,
    ExternalServeDiscoveryCache,
    type ExternalServeDiscoveryOptions,
    promoteSurvivingInbox,
    pruneInvalidPeerQueues,
    resolveDefaultPeerEndpoint,
    resolveDefaultPeerModelPolicy,
    resolvePeerAllowedModels,
    resolvePeerQueueLimits,
    type StoredIncomingLink,
    type StoredOutgoingLink,
    validatePeerDisplayName,
    validatePeerFolderBindings,
} from "./peers/index.ts";
import { type PeerRequestOp, type PeerRequestRole, requestPerson } from "./requests.ts";
import { sweepAssets } from "./artifacts.ts";
import { Attribution, type Missing } from "./attribution.ts";
import { Delegation, type RecoveredRefChanges } from "./delegation-service.ts";
import { Browsers } from "./browser.ts";
import type { BrowserState } from "./browser/page.ts";
import { Collab, REACTIONS } from "./collab.ts";
import { Commands } from "./commands.ts";
import { ExtensionCompaction } from "./extension-compaction.ts";
import { ExtensionSessions } from "./extension-sessions.ts";
import { isolatedToolBlock } from "./isolated-workspace.ts";
import {
    checkWorktreeDestinationSafety,
    inspectEligibleLocalGitRepoRootSync,
    type Worktree,
    type WorktreeDestinationSafety,
} from "./worktrees.ts";
import { LinkedSessions } from "./linked-sessions.ts";
import { removeAvatar, saveAvatar } from "./avatars.ts";
import { APP_ROOT, ConfigStore, helloUser, modulesWith, type User } from "./config.ts";
import {
    ArtifactsDoc,
    AuthorsDoc,
    BackgroundDoc,
    type BackgroundTask,
    BrowserDoc,
    ChatDoc,
    type ChatMessage,
    DecisionsDoc,
    DelegationDoc,
    type DelegationState,
    DeletedDoc,
    FolderFavoritesDoc,
    MemoryDoc,
    PeerAdmissionDoc,
    type PeerOrigin,
    PeerQueueDoc,
    PeerWorkerProxiesDoc,
    RequestRefsDoc,
    RunFailureDoc,
    type RunStop,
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
import { FolderFavorites } from "./folder-favorites.ts";
import { Gallery } from "./gallery.ts";
import { Goals } from "./goals.ts";
import {
    type ApprovalRequest,
    Approvals,
    type ModelRequestShaper,
    type PeerGuardContext,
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
import { Memory } from "./memory.ts";
import type { RunOutcomes } from "./extensions/run-outcomes.ts";
import { modelList } from "./models.ts";
import { readPending as readPendingUpdate } from "./update-state.ts";
import { Updates } from "./updates.ts";
import { pocketPackage, pocketVersion } from "./versions.ts";
import { serverBuild } from "./build.ts";
import { presentedBuild } from "./entry-presentation.ts";
import { compactionReader, type ReserveModel } from "./compaction.ts";
import { configureHttp } from "./net.ts";
import { workspaceBoundary, workspaceNamespace, workspaceScheme } from "./paths.ts";
import {
    isWorkspaceAccess,
    type WorkspaceAccess,
    type WorkspaceWriteCapabilities,
} from "./workspace-access.ts";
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
    UsageRefresher,
    UsageStore,
    type UsageProvider,
    type UsageRefreshResult,
    type UsageSnapshot,
} from "./usage.ts";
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
import { SeenLooks } from "./seen.ts";
import { BackgroundTasks } from "./background.ts";
import { SessionCleanup } from "./session-cleanup.ts";
import { runStartupPurgeIfScheduled } from "./sqlite-purge.ts";
import { Shares } from "./share.ts";
import { CommandEnvs, HiddenValues, wrapEnv } from "./hidden.ts";
import { TurnNotes } from "./turn-notes.ts";
import { withQuietLimit } from "./deadline.ts";
import { AppEventBus } from "./app-events.ts";
import { checkValues } from "./extension-points.ts";
import { PublicLinks } from "./public-links.ts";
import { Shell } from "./shell.ts";
import type { ProjectTrust, TrustChoice } from "./skills.ts";
import { Spend } from "./spend.ts";
import { Transcripts } from "./transcripts.ts";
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
    extensions,
    extensionSettings,
    GUARD_FILE,
    guardStatus,
    localClassifierStatus,
    type OwnerSettingsAccess,
    reloadExtension,
    removeLocalClassifier,
    setApprovalRule,
    setClassifierModel,
    setDefaultModel,
    setExtensionEnabled,
    setExtensionSettings,
    setLimitWaitHours,
    setModelAutoCompactAt,
    setPipCompactAt,
    setSubagentModels,
    setThemeDefault,
    setupGuardModel,
    setupLocalClassifier,
    themeDefaultStillHere,
} from "./app/owner-settings.ts";
import { SkillsContext } from "./app/skills-context.ts";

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
/** How long the server waits, after the harness closes, for each workspace provider's `shutdown()`. */
const PROVIDER_SHUTDOWN_LIMIT_MS = 5000;
const MAX_DESCRIBE_PATH = 1024;
const MAX_DESCRIBE_PLATFORM = 64;
const DESCRIBE_DISALLOWED = /[\u0000-\u001f\u007f\u2028\u2029]/;
const BROWSER_EXTENSION = "pocket-browser";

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

/** Generic refusal when a workspace provider's `maySteer` denies steering in a session. */
const WORKSPACE_STEER_DENIED =
    "You cannot steer this session: its workspace allows only some people to steer.";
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
    /** Tests inject a deterministic bounded peer transport for outbound peer calls (`peers/transport.ts`). */
    peerTransport?: PeerTransport;
    /** Optional outbound peer timeout overrides for tests (`peers/client.ts`). */
    peerClientTimeouts?: {
        readonly actionTimeoutMs?: number;
        readonly probeTimeoutMs?: number;
        readonly listTimeoutMs?: number;
    };
    /** Optional A-side relay concurrency/cache/backoff bounds for tests (`peers/client.ts`). */
    peerRelayLimits?: PeerRelayLimits;
    /** Explicit owner-configured local folder bindings (`label -> local path`) for peer start scope. Default-deny when absent. */
    peerFolderBindings?: Readonly<Record<string, string>>;
    /** Optional deterministic timer implementation for `PeerService`'s single bounded idle-expiry timer. */
    peerTimers?: PeerServiceTimer;
    /** Optional narrower durable peer queue caps (per conversation/link items, bytes, batch scan). */
    peerQueueLimits?: Partial<PeerQueueLimits>;
    /** Optional validated server display name for Peers (defaults to OS hostname). */
    peerDisplayName?: string;
    /** Optional durable B-side peer run-outcomes retention/clock overrides for tests. */
    peerRunOutcomesOptions?: PeerRunOutcomesOptions;
    /** Optional report-sender timing/cap overrides (primarily for deterministic tests). */
    peerReportSenderOptions?: Partial<
        Pick<
            PeerReportSenderOptions,
            | "retryBaseMs"
            | "retryMaxMs"
            | "maxAttempts"
            | "maxQueuePerLink"
            | "timeoutMs"
            | "onDeliveryEvent"
        >
    >;
    /** Optional durable A-side remote worker follower poll/backoff/cutoff overrides for tests. */
    peerWorkerFollowOptions?: PeerWorkerFollowOptions;
    /** Optional A-side pending-call / proxy admission cap overrides for tests. */
    peerAgentSessionsLimits?: PeerAgentSessionsLimits;
    /** Optional overrides for passive external Tailscale Serve discovery (primarily tests). */
    peerExternalServeDiscoveryOptions?: ExternalServeDiscoveryOptions;
    /** Optional configuration for the dedicated peer-protocol-only direct tailnet TLS 1.3 listener. */
    peerDirectListenerOptions?: PeerDirectListenerOptions;
    /** Test-only opt-in allowing loopback endpoints (`127.0.0.1` / `[::1]`) for `tailnet-pin` transport. */
    peerAllowLoopbackPeerPin?: boolean;
}

type GenerationDispatchPermit =
    | {
          status: "pending";
          readonly conversationId: ConversationId;
          readonly taskId: TaskId;
      }
    | {
          status: "denied";
          readonly conversationId: ConversationId;
          readonly taskId: TaskId;
          readonly reason: string;
      }
    | {
          status: "allowed";
          readonly kind: "peer";
          readonly conversationId: ConversationId;
          readonly taskId: TaskId;
          readonly linkId: string;
          readonly principalId: string;
          readonly callerPeerId: PeerId;
          readonly role: PeerRequestRole;
          readonly ops: readonly PeerRequestOp[];
          readonly service: PeerService;
          readonly generation: number;
          readonly linkPolicyGeneration: number;
      }
    | {
          status: "allowed";
          readonly kind: "local";
          readonly conversationId: ConversationId;
          readonly taskId: TaskId;
          readonly payer: string;
          readonly requesters: readonly string[];
      };

const NOOP_GENERATION_SPAN: TelemetrySpan = {
    startSpan: async (_options, callback) => callback(NOOP_GENERATION_SPAN),
    addLink: () => {},
    addEvent: () => {},
    setAttributes: () => {},
    setStatus: () => {},
};

export class PocketApp {
    readonly config: ConfigStore;
    /** Push subscriptions and their keys; undefined until the server opened. */
    pushStore: PushStore | undefined;
    /** Single lazily-constructed peer lifecycle service; undefined while Peers has never been turned on. */
    #peers: PeerService | undefined;
    #peersStartupError: string | undefined;
    readonly #peerTransport: PeerTransport | undefined;
    readonly #peerAllowLoopbackPeerPin: boolean;
    readonly #peerDirectListener: PeerDirectListenerManager;
    readonly #peerExternalServeDiscovery: ExternalServeDiscoveryCache;
    readonly #peerClientTimeouts:
        | {
              readonly actionTimeoutMs?: number;
              readonly probeTimeoutMs?: number;
              readonly listTimeoutMs?: number;
          }
        | undefined;
    readonly #peerRelayLimits: PeerRelayLimits | undefined;
    readonly #rawPeerFolderBindings: Readonly<Record<string, string>> | undefined;
    readonly #peerTimers: PeerServiceTimer | undefined;
    readonly #peerQueueLimits: PeerQueueLimits;
    readonly #peerDisplayName: string | undefined;
    readonly #peerRunOutcomesOptions: PeerRunOutcomesOptions | undefined;
    readonly #peerReportSenderOptions:
        | Partial<
              Pick<
                  PeerReportSenderOptions,
                  | "retryBaseMs"
                  | "retryMaxMs"
                  | "maxAttempts"
                  | "maxQueuePerLink"
                  | "timeoutMs"
                  | "onDeliveryEvent"
              >
          >
        | undefined;
    #peerFolderBindingsCache: ReadonlyMap<string, string> | undefined;
    #peerClient: PeerClient | undefined;
    readonly peerAgentRead = new PeerAgentReadService(this);
    readonly peerAgentSessions: PeerAgentSessionsService;
    #peerEvents: PeerEventFeed | undefined;
    #peerApprovals: PeerApprovalsBridge | undefined;
    #peerRunOutcomes: PeerRunOutcomesJournal | undefined;
    #peerReportsInbox: PeerReportsInbox | undefined;
    #peerReportSender: PeerReportSender | undefined;
    /** Active `LiveDoc.run.inputs` submission IDs tracked per busy conversation for durable run-end journaling. */
    readonly #activeRunSubmissions = new Map<ConversationId, readonly string[]>();
    /** Lazily constructed internal B-side human peer start/message delivery adapter (no live HTTP route yet). */
    #peerMutations: PeerMutationDelivery | undefined;
    #peerTransferDestination: PeerTransferDestination | undefined;
    /** Durable background courier draining conversation-scoped `PeerQueueDoc` one peer link at a time. */
    readonly peerQueueTask: PeerQueueTask;
    /** Durable `afterTools` task delivering exact-task-scoped same-link peer steers at safe tool boundaries. */
    readonly peerSteerTask: PeerSteerTask;
    /** Durable A-side outbound follower task pulling terminal outcomes and spend from B per remote worker. */
    readonly peerWorkerFollowTask: PeerWorkerFollowTask;
    /** Conversations currently holding queued peer inputs in `PeerQueueDoc`. */
    readonly #peerQueued = new Set<ConversationId>();
    /** Active B-side peer lifecycle cleanup promises tracked for flush and clean shutdown. */
    readonly #peerLifecycleOps = new Set<Promise<void>>();
    /** Incoming link ids currently inside an explicit `PocketApp` lifecycle call (avoids duplicate work). */
    readonly #explicitPeerLifecycleLinks = new Set<string>();
    /** True while inside explicit `pruneExpiredPeerLinks()` (avoids duplicate work). */
    #inExplicitPeerExpiry = false;
    /** Per-invocation authorization permits checked irrevocably at the provider dispatch boundary. */
    readonly #dispatchPermits = new WeakMap<AbortSignal, GenerationDispatchPermit>();
    /** Active `pi.generation` `request`/`poll` telemetry spans mapped to their phase and task id. */
    readonly #generationPhaseSpans = new WeakMap<
        object,
        { readonly phase: "request" | "poll"; readonly taskId: number }
    >();
    /** Combined Harness telemetry context tracking both `SessionCompaction` and `GenerationTask` spans. */
    readonly #harnessTelemetry: TelemetryContext;
    /** True once `#open()` has called `harness.resume()` so deferred promotions never resume early. */
    #resumed = false;
    /** Surviving local inbox promotions deferred until `#open()` resumes the harness. */
    readonly #pendingPromotions: { id: ConversationId; task?: TaskId }[] = [];
    readonly approvals = new Approvals(
        (id) => this.attribution.requesterOf(id),
        (id, by) => this.steeringUser(id, by) !== undefined,
        (id, pinned) => this.isPeerGuardAuthorized(id, pinned),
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
    /** On-demand subscription usage refresher with per-provider cooldowns (`usage.ts`). */
    readonly usageRefresher: UsageRefresher;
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
    /** Authoritative human message refs and delegation provenance (`delegation-service.ts`). */
    readonly delegation = new Delegation(this);
    /** The conversation's folder: files, the viewer, changes, and uploads. */
    readonly workspace = new Workspace(this);
    /** The conversation's stored history, as people read it. */
    readonly transcripts = new Transcripts(this);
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
    /** Each person's favorite working folders, shared by their devices. */
    readonly folderFavorites = new FolderFavorites(this);
    /** When each person last looked at each session, shared by their devices, in memory (`seen.ts`). */
    readonly seen = new SeenLooks(this);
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
        { token: symbol; seq: number; provider: WorkspaceProvider }[]
    >();
    #workspaceProviderSeq = 0;
    #peerSandboxProvisioner:
        { readonly token: symbol; readonly provisioner: PeerSandboxProvisioner } | undefined;
    #peerSandboxAvailable = false;
    #peerSandboxCheckSeq = 0;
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
    /** Notify-enabled background tasks that exited but have not yet delivered `[background]` (`untold`). */
    readonly #backgroundUntold = new Map<ConversationId, number>();
    /** Pending Step 2 delegation plan expiry deadlines per conversation, sorted ascending. */
    readonly #pendingPlanDeadlines = new Map<ConversationId, number[]>();
    /** Next timer to durably expire overdue pending delegation plans without owner action. */
    #planExpiryTimer: ReturnType<typeof setTimeout> | undefined;
    /** Conversations whose `SubagentsDoc` currently has active reporters, courier, or queued outbox reports. */
    readonly #subagentActivity = new Set<ConversationId>();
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
    /** Removed conversations and the only background folders their watches or sweeper may still use. */
    #removed = new Map<string, ManagedFolderProof | undefined>();
    /** The session each removed session was forked from: a live fork still reads its uploads through it. */
    #removedForks = new Map<string, SessionMeta["forkedFrom"]>();
    #sessionsTimer: NodeJS.Timeout | undefined;
    #usageTimer: NodeJS.Timeout | undefined;
    #pipTuneTimer: NodeJS.Timeout | undefined;
    #seenPruneTimer: NodeJS.Timeout | undefined;
    #moveUpTimer: NodeJS.Timeout | undefined;
    readonly #pendingMoveUp = new Map<ConversationId, number>();
    /** The extensions installed now: every conversation runs with them, except PiP's own, which PiP alone selects. */
    #registry: Registry | undefined;
    #unsubscribeCommits: (() => void) | undefined;
    #unsetComponents: (() => void) | undefined;
    #unsubscribeRunEnds: (() => void) | undefined;
    #unsubscribeApprovals: (() => void) | undefined;
    #unsubscribeBrowsers: (() => void) | undefined;
    #unsubscribeOwnerChange: (() => void) | undefined;
    #lockFile: string;
    #releaseLock: (() => void) | undefined;
    #db: NodeSqliteDatabase | undefined;
    #dbPath: string | undefined;
    #openingStorage: Storage | undefined;
    #restoredThrough = 0;
    #closingStarted = false;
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
        this.#bootHead = readGitHeadSync(this.#appRoot);
        this.#home = options.home ?? (process.env.HOME || homedir());
        this.now = options.now ?? Date.now;
        this.dataDir = options.dataDir;
        this.defaultCwd = options.defaultCwd;
        this.supervised = options.supervised;
        this.#peerTransport = options.peerTransport;
        this.#peerAllowLoopbackPeerPin = options.peerAllowLoopbackPeerPin === true;
        this.#peerDirectListener = new PeerDirectListenerManager({
            dataDir: this.dataDir,
            peerIngress: createPeerIngress(this),
            nowMs: () => this.now(),
            log: (line) => this.#log(line),
            ...options.peerDirectListenerOptions,
        });
        this.#peerExternalServeDiscovery = new ExternalServeDiscoveryCache({
            clock: { now: () => this.now() },
            ...options.peerExternalServeDiscoveryOptions,
        });
        this.#peerClientTimeouts = options.peerClientTimeouts;
        this.#peerRelayLimits = options.peerRelayLimits;
        this.#rawPeerFolderBindings = options.peerFolderBindings;
        this.#peerTimers = options.peerTimers;
        this.#peerQueueLimits = resolvePeerQueueLimits(options.peerQueueLimits);
        this.#peerDisplayName = options.peerDisplayName;
        this.#peerRunOutcomesOptions = options.peerRunOutcomesOptions;
        this.#peerReportSenderOptions = options.peerReportSenderOptions;
        this.peerAgentSessions = new PeerAgentSessionsService(
            this,
            options.peerAgentSessionsLimits,
        );
        this.#harnessTelemetry = {
            startSpan: async (spanOptions, callback) => {
                if (
                    spanOptions.name === "pi.durable.phase" &&
                    spanOptions.attributes?.["task.name"] === "pi.generation" &&
                    spanOptions.attributes?.kind === "run" &&
                    (spanOptions.attributes?.phase === "request" ||
                        spanOptions.attributes?.phase === "poll") &&
                    typeof spanOptions.attributes?.["task.id"] === "number"
                ) {
                    const span: TelemetrySpan = {
                        startSpan: async (_childOptions, childCallback) =>
                            childCallback(NOOP_GENERATION_SPAN),
                        addLink: () => {},
                        addEvent: () => {},
                        setAttributes: () => {},
                        setStatus: () => {},
                    };

                    this.#generationPhaseSpans.set(span, {
                        phase: spanOptions.attributes.phase,
                        taskId: spanOptions.attributes["task.id"],
                    });

                    return callback(span);
                }

                return this.sessionCompaction.telemetry.startSpan(spanOptions, callback);
            },
        };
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
        this.#unsubscribeOwnerChange = this.config.onOwnerChange(() =>
            this.refreshPeerWorkerViews(true),
        );
        this.managedStorage = new ManagedStorage(options.dataDir);
        this.canonicalDataDir = this.managedStorage.canonicalDataDir;
        this.peerQueueTask = createPeerQueueTask(this);
        this.peerSteerTask = createPeerSteerTask(this);
        this.peerWorkerFollowTask = createPeerWorkerFollowTask(
            this,
            options.peerWorkerFollowOptions,
        );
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
        const resolveWorkspace = (cwd: string) =>
            workspaceNamespace(cwd, (target) => this.describeWorkspace(target));

        this.secrets = new CoreSecrets({
            hidden: this.hidden,
            config: this.config,
            dataDir: this.dataDir,
            agentDir: getAgentDir(),
            settingsOf: (module) => this.webs.settingsOf(module),
            log: (line) => this.#log(line),
            workspaceNamespace: resolveWorkspace,
        });
        this.guard = new LancetGuard(this.dataDir);
        this.guard.workspaceNamespace = resolveWorkspace;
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
        this.#modelCache = undefined;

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

        if (this.config.peersEnabled) {
            try {
                const service = this.#ensurePeerService();

                service.enable();
                this.#peerEvents = new PeerEventFeed(this);
                this.#peerApprovals = new PeerApprovalsBridge(this);
                this.#peerRunOutcomes = new PeerRunOutcomesJournal(
                    this,
                    this.#peerRunOutcomesOptions,
                );
                this.#startPeerReports(service);
                this.#peersStartupError = undefined;

                if (
                    this.peersEnabled &&
                    !service.storageFaulted &&
                    this.#peerDirectListener.hasPersistedState(service.publicIdentity().id)
                ) {
                    try {
                        await this.#peerDirectListener.ensureStarted(service.localIdentity());
                    } catch (directError) {
                        this.#log(`Direct peer listener failed to start: ${describe(directError)}`);
                    }
                }
            } catch (error) {
                this.#peerEvents?.dispose();
                this.#peerEvents = undefined;
                this.#peerApprovals?.dispose();
                this.#peerApprovals = undefined;
                this.#peerRunOutcomes?.dispose();
                this.#peerRunOutcomes = undefined;
                this.#disposePeerReports();
                this.#peersStartupError = describe(error);
                this.#log(`Peers failed to start: ${this.#peersStartupError}`);
            }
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
        // Inner irrevocable provider-boundary veto (right above the real/faux provider, inside LimitGate).
        this.#installProviderDispatchVeto(this.models, true);
        measureModelStreams(this.models);
        // Outside the timing wrapper: each attempt is timed on its own, not the wait before it.
        this.limits.install(this.models);
        // Outermost: it sees each real request finish, and replays it through the wrappers below.
        this.cacheKeeper.install(this.models);
        // Outer irrevocable provider-boundary veto: denied dispatches never enter LimitGate or CacheKeeper.
        this.#installProviderDispatchVeto(this.models, false);
        // Shapes Pi Durable's ordinary-session `CompactionTask.summarize` input without altering its lifecycle.
        this.sessionCompaction.install(this.models);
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
                    this.peerQueueTask,
                    this.peerSteerTask,
                    this.peerWorkerFollowTask,
                ],
                // Core security hooks: isolate untrusted workspaces before tool execution, enforce peer
                // payer isolation / live authorization / spend limits before provider requests/tools,
                // deliver verified exact-task same-link peer steers at safe post-tool boundaries,
                // and hide secrets on results.
                hooks: [
                    hook(GenerationTask, {
                        beforeRequest: async (_request, api, context) => {
                            await this.#guardGenerationBeforeRequest(
                                api.conversationId,
                                api.taskId,
                                context,
                            );

                            return undefined;
                        },
                        afterTools: async (_assistant, _results, api, hookContext) => {
                            if (!this.peersEnabled || !this.hasPeerQueued(api.conversationId)) {
                                return undefined;
                            }

                            const targetTaskId = Number(api.taskId);
                            const peerQueue = await api.snapshot(
                                PeerQueueDoc,
                                api.conversationId,
                                hookContext,
                            );

                            if (
                                peerQueue === undefined ||
                                !peerQueue.items.some(
                                    (item) =>
                                        item.mode === "steer" &&
                                        item.targetRunTaskId === targetTaskId,
                                )
                            ) {
                                return undefined;
                            }

                            return {
                                tasks: [
                                    hookTask(this.peerSteerTask, {
                                        generationTaskId: targetTaskId,
                                    }),
                                ],
                            };
                        },
                    }),
                    hook(ToolTask, {
                        beforeTool: async (call, api, context) => {
                            const agent = await api.snapshot(AgentDoc, api.conversationId, context);
                            const cwd = agent?.cwd ?? this.cwdOf(api.conversationId);

                            if (
                                this.isIsolatedWorkspace(cwd) ||
                                this.isIsolatedConversation(api.conversationId)
                            ) {
                                const activeScheme = this.workspaceScheme(cwd);
                                const activeSsh =
                                    activeScheme === "ssh" && this.#workspaceProviders.has("ssh")
                                        ? "ssh"
                                        : undefined;
                                const block = isolatedToolBlock(
                                    call.name,
                                    call.arguments,
                                    activeSsh === undefined
                                        ? undefined
                                        : { workspaceScheme: activeSsh },
                                );

                                if (block !== undefined) {
                                    return { block };
                                }
                            }

                            const requester = this.attribution.requesterOf(api.conversationId);
                            const isPeerRequester = isPeerPrincipalId(requester);

                            if (isPeerRequester) {
                                if (!this.canPeerRunConversation(api.conversationId, requester)) {
                                    return {
                                        block: "The peer link that requested this turn is no longer authorized to run tools in this session.",
                                    };
                                }

                                const spendWhy = this.spend.heldBack(api.conversationId, requester);

                                if (spendWhy !== undefined) {
                                    return { block: `Pi stopped: ${spendWhy}.` };
                                }

                                if (call.name === "memory") {
                                    return {
                                        block: "Peer-requested turns cannot read or modify server memory.",
                                    };
                                }

                                if (call.name === "ask_someone") {
                                    return {
                                        block: "Peer-requested turns cannot create external share questions.",
                                    };
                                }

                                if (call.name === "delegation") {
                                    return {
                                        block: "Peer-requested turns cannot propose or manage delegation plans.",
                                    };
                                }

                                if (
                                    this.attribution
                                        .peerRolesOf(api.conversationId)
                                        .includes("agent")
                                ) {
                                    const args =
                                        call.arguments !== null &&
                                        typeof call.arguments === "object" &&
                                        !Array.isArray(call.arguments)
                                            ? (call.arguments as Record<string, unknown>)
                                            : {};

                                    if (
                                        call.name === "team" &&
                                        (args.action === "start" ||
                                            args.on !== undefined ||
                                            looksLikePeerAddress(args.to))
                                    ) {
                                        return {
                                            block: "Remote peer workers cannot delegate sessions or use peer links.",
                                        };
                                    }

                                    if (call.name === "subagent" && args.action === "spawn") {
                                        return {
                                            block: "Remote peer workers cannot spawn subagents.",
                                        };
                                    }

                                    if (call.name === "approvals") {
                                        return {
                                            block: "Remote peer workers cannot approve or manage approvals.",
                                        };
                                    }
                                }
                            }

                            if (
                                this.peerOriginOf(api.conversationId) !== undefined ||
                                isPeerRequester
                            ) {
                                const args =
                                    call.arguments !== null &&
                                    typeof call.arguments === "object" &&
                                    !Array.isArray(call.arguments)
                                        ? (call.arguments as Record<string, unknown>)
                                        : {};

                                if (
                                    (typeof args.cwd === "string" &&
                                        this.workspaceScheme(args.cwd.trim()) !== undefined) ||
                                    (typeof args.folder === "string" &&
                                        this.workspaceScheme(args.folder.trim()) !== undefined)
                                ) {
                                    return {
                                        block: "Peer-origin sessions cannot use remote or sandbox workspaces.",
                                    };
                                }

                                if (
                                    (call.name === "team" ||
                                        call.name === "sessions" ||
                                        call.name.startsWith("session_") ||
                                        call.name === "approvals" ||
                                        call.name === "repo_watch") &&
                                    (args.on !== undefined ||
                                        looksLikePeerAddress(args.to) ||
                                        looksLikePeerAddress(args.handle))
                                ) {
                                    return {
                                        block: "Peer-origin sessions cannot use remote peer machines.",
                                    };
                                }

                                if (call.name === "delegation" && Array.isArray(args.slots)) {
                                    for (const rawSlot of args.slots) {
                                        const slot =
                                            rawSlot !== null && typeof rawSlot === "object"
                                                ? (rawSlot as Record<string, unknown>)
                                                : undefined;

                                        if (slot === undefined) {
                                            continue;
                                        }

                                        if (typeof slot.on === "string" && slot.on.trim() !== "") {
                                            return {
                                                block: "Peer-origin sessions cannot use remote peer machines.",
                                            };
                                        }

                                        if (
                                            typeof slot.folder === "string" &&
                                            this.workspaceScheme(slot.folder.trim()) !== undefined
                                        ) {
                                            return {
                                                block: "Peer-origin sessions cannot use remote or sandbox workspaces.",
                                            };
                                        }
                                    }
                                }

                                if (call.name.startsWith("peer")) {
                                    return {
                                        block: "Peer-origin sessions cannot use other peer links.",
                                    };
                                }
                            } else {
                                const args =
                                    call.arguments !== null &&
                                    typeof call.arguments === "object" &&
                                    !Array.isArray(call.arguments)
                                        ? (call.arguments as Record<string, unknown>)
                                        : {};

                                if (
                                    (args.on !== undefined ||
                                        looksLikePeerAddress(args.to) ||
                                        looksLikePeerAddress(args.handle)) &&
                                    (call.name === "team" ||
                                        call.name === "sessions" ||
                                        call.name.startsWith("session_") ||
                                        call.name === "approvals" ||
                                        call.name === "repo_watch")
                                ) {
                                    const ancestry = inspectAncestryPeerOrigin(
                                        Number(this.rootOf(api.conversationId)),
                                        this.#sessions,
                                    );

                                    if (ancestry !== "none") {
                                        return {
                                            block:
                                                ancestry === "peer_origin"
                                                    ? "Descendants of peer-origin sessions cannot use remote peer machines."
                                                    : "Session ancestry could not be verified safely for remote peer access.",
                                        };
                                    }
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
        const host = createPocketHost(this, registry, {
            registerModelProvider: (provider, config) =>
                this.#registerModelProvider(provider, config),
            shapers: this.#shapers,
            restoredThrough: () => this.#restoredThrough,
        });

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
            {
                webs: this.webs,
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
                telemetry: this.#harnessTelemetry,
                now: this.now,
                env: ({ conversationId, cwd }) =>
                    this.#wrapped(conversationId, cwd ?? this.defaultCwd),
                conversationCreated: async (tx, conversation) => {
                    // Every conversation gets the app's documents up front, so views can read them from the start.
                    await tx.doc(AuthorsDoc, conversation.id);
                    await tx.doc(ArtifactsDoc, conversation.id);
                    await tx.doc(SubagentsDoc, conversation.id);
                    await tx.doc(RequestRefsDoc, conversation.id);
                    await tx.doc(DelegationDoc, conversation.id);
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
        await this.#peerRunOutcomes?.loadAndRecover(storage);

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
            this.delegation.scheduleSettledCheck(id);

            if (root !== id) {
                this.delegation.scheduleSettledCheck(root);
            }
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

        // Finish or cancel any two-phase peer stop/start interrupted before completion.
        // Skip entirely when Peers is off so default-off startup never instantiates the admission
        // coordinator or scans `PeerAdmissionDoc`.
        if (this.peersEnabled) {
            this.#pinPeerFolderBindingsIfPossible();
            await this.recoverPendingPeerMutations({ waitForTask: false });
        }

        this.harness.resume();
        this.#resumed = true;

        for (const pending of this.#pendingPromotions.splice(0)) {
            void this.promoteSurvivingInbox(pending.id, pending.task);
        }

        this.surfacePending.resume();
        this.#seenPruneTimer = setInterval(() => this.seen.prune(), 3_600_000);
        this.#seenPruneTimer.unref();
        void this.linkedSessions
            .sweep()
            .catch((error: unknown) =>
                this.#log(`linked session reports not swept: ${describe(error)}`),
            );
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
        this.#rebuildLinkedChildren();
        const conversations: ConversationId[] = [];
        const unrecorded = new Map<ConversationId, Missing[]>();
        const pendingRefs = new Map<ConversationId, RecoveredRefChanges>();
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
                    this.#activeRunSubmissions.set(
                        id,
                        live.run.inputs.map((subId) => String(subId)),
                    );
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
                    live,
                );

                if (missing.length > 0) {
                    unrecorded.set(id, missing);
                }

                const refChanges = await this.delegation.recover(
                    storage,
                    id,
                    await this.harness.snapshot(RequestRefsDoc, id, context),
                );

                if (refChanges !== undefined) {
                    pendingRefs.set(id, refChanges);
                }

                this.#noteSubagents(id, await this.harness.snapshot(SubagentsDoc, id, context));
                this.#noteBackground(id, await this.harness.snapshot(BackgroundDoc, id, context));
                const delegationSnap = await this.harness.snapshot(DelegationDoc, id, context);

                this.delegation.seedRecovery(id, delegationSnap);
                this.#noteDelegation(id, delegationSnap);

                if (
                    Object.values(delegationSnap?.handoffs ?? {}).some(
                        (record) => record.target === "antigravity" && record.status === "running",
                    )
                ) {
                    void this.delegation.reconcileAntigravityHandoffs(id).catch(() => {});
                }

                const surfaces = (await this.harness.snapshot(SurfacesDoc, id, context))?.items;

                // An action a restart cut off between its record and its delivery.
                this.surfacePending.note(id, surfaces);
                this.#noteCards(id, surfaces);
                this.#noteInbox(id, await this.harness.snapshot(InboxDoc, id, context));
                const peerQueue = await this.harness.snapshot(PeerQueueDoc, id, context);

                if ((peerQueue?.items.length ?? 0) > 0) {
                    this.#peerQueued.add(id);
                }
            }

            cursor = page.next;
        } while (cursor !== undefined);

        await this.attribution.repair(unrecorded);
        await this.delegation.repair(pendingRefs);

        for (const id of conversations) {
            this.delegation.scheduleSettledCheck(id);
        }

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
        const settledDetailsNow = new Map<
            ConversationId,
            {
                readonly id: number;
                readonly status: "done" | "unanswered";
                readonly entry?: number;
                readonly answer?: number;
                readonly requestId?: string;
            }[]
        >();
        const entryTimes = new Map<EntryId, number>();
        const touched = new Set<ConversationId>();

        for (const change of publication.changes) {
            if (change.type === "entry") {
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
                const settled = settledNow.get(change.value.conversationId) ?? new Set<number>();

                settled.add(Number(change.value.id));
                settledNow.set(change.value.conversationId, settled);
                const details = settledDetailsNow.get(change.value.conversationId) ?? [];

                details.push({
                    id: Number(change.value.id),
                    status: change.value.status,
                    ...(change.value.entry === undefined
                        ? {}
                        : { entry: Number(change.value.entry) }),
                    ...(change.value.status === "done"
                        ? { answer: Number(change.value.answer) }
                        : {}),
                    ...(change.value.requestId === undefined
                        ? {}
                        : { requestId: change.value.requestId }),
                });
                settledDetailsNow.set(change.value.conversationId, details);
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
                this.spend.countedChanged(
                    change.value as {
                        people: Record<string, number>;
                        peerSessions?: Record<string, Record<string, number>>;
                    },
                );
                alreadyPaid = true;
            }
        }

        let usageOrRunChanged = false;
        let handoffNeedsFlush = false;

        // Usage in a commit is from the work that was going on before it: it is counted before a message the same
        // commit places changes whom Pi works for.
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.record.kind === UsageDoc.definition.kind &&
                change.conversationId !== undefined
            ) {
                usageOrRunChanged = true;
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

        const liveUpdates: { id: ConversationId; live: LiveState | undefined }[] = [];
        const prevRequesters = new Map<ConversationId, string | undefined>();

        const notePrevRequester = (id: ConversationId) => {
            if (!prevRequesters.has(id)) {
                prevRequesters.set(id, this.attribution.requesterOf(id));
            }
        };

        for (const change of publication.changes) {
            if (change.type === "document") {
                if (change.record.kind === LiveDoc.definition.kind) {
                    usageOrRunChanged = true;

                    if (change.conversationId !== undefined) {
                        notePrevRequester(change.conversationId);
                        liveUpdates.push({
                            id: change.conversationId,
                            live:
                                change.kind === "change" ? (change.value as LiveState) : undefined,
                        });
                    }
                }

                if (
                    change.record.kind === PeerQueueDoc.definition.kind &&
                    change.conversationId !== undefined
                ) {
                    const count =
                        change.kind === "change"
                            ? ((change.value as { items?: readonly unknown[] }).items?.length ?? 0)
                            : 0;

                    if (count > 0) {
                        this.#peerQueued.add(change.conversationId);
                    } else {
                        this.#peerQueued.delete(change.conversationId);
                    }
                }

                if (
                    change.record.kind === PeerWorkerProxiesDoc.definition.kind &&
                    change.conversationId !== undefined
                ) {
                    this.spend.remoteSpendChanged(
                        change.conversationId,
                        change.kind === "change"
                            ? (change.value as {
                                  items?: Readonly<Record<string, { countedSpendUsd?: number }>>;
                              })
                            : null,
                    );
                }

                if (
                    this.#documentCommitted(
                        change,
                        failedNow,
                        abortedNow,
                        settledNow,
                        settledDetailsNow,
                        entryTimes,
                    )
                ) {
                    sessionsChanged = true;
                }
            } else if (change.type === "submission") {
                notePrevRequester(change.value.conversationId);
                this.attribution.submissionCommitted(change.value);
                this.delegation.submissionCommitted(change.value);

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

        for (const { id, live } of liveUpdates) {
            this.attribution.liveChanged(id, live);
        }

        for (const [id, prevRequester] of prevRequesters) {
            const nextRequester = this.attribution.requesterOf(id);

            if (
                prevRequester !== undefined &&
                nextRequester !== prevRequester &&
                this.spend.hasOwed(id)
            ) {
                handoffNeedsFlush = true;
            }
        }

        if (handoffNeedsFlush) {
            void this.spend
                .flush()
                .catch((error: unknown) => this.#log(`spend not counted: ${describe(error)}`));
        }

        if (usageOrRunChanged || alreadyPaid) {
            this.spend.checkOverLimit();
        }

        if (sessionsChanged) {
            this.#scheduleSessions();
        }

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

    /** A document changed: the views that show it update. True when the session list changed too. */
    #documentCommitted(
        change: Extract<DocumentCommitChange, { type: "document" }>,
        failedNow: ReadonlyMap<ConversationId, string>,
        abortedNow: ReadonlySet<ConversationId>,
        settledNow: ReadonlyMap<ConversationId, ReadonlySet<number>>,
        settledDetailsNow: ReadonlyMap<
            ConversationId,
            readonly {
                readonly id: number;
                readonly status: "done" | "unanswered";
                readonly entry?: number;
                readonly answer?: number;
                readonly requestId?: string;
            }[]
        >,
        entryTimes: ReadonlyMap<EntryId, number>,
    ): boolean {
        const kind = change.record.kind;
        const id = change.conversationId;
        // A retired document reads as none.
        const value = change.kind === "change" ? change.value : null;
        let sessionsChanged = false;

        if (kind === BackgroundDoc.definition.kind && id !== undefined) {
            const bgValue = value as { items: Record<string, BackgroundTask> } | null;

            if (this.#noteBackground(id, bgValue)) {
                sessionsChanged = true;
            }

            if (
                bgValue !== null &&
                Object.values(bgValue.items).some(
                    (item) =>
                        item.key?.startsWith("antigravity:") === true &&
                        item.status !== "running" &&
                        item.status !== "starting",
                )
            ) {
                void this.delegation.reconcileAntigravityHandoffs(id).catch(() => {});
            }

            this.delegation.scheduleSettledCheck(id);
            const root = this.rootOf(id);

            if (root !== id) {
                this.delegation.scheduleSettledCheck(root);
            }
        }

        if (kind === InboxDoc.definition.kind && id !== undefined) {
            if (this.#noteInbox(id, value as InboxState | null)) {
                sessionsChanged = true;
            }

            this.delegation.scheduleSettledCheck(id);
            const root = this.rootOf(id);

            if (root !== id) {
                this.delegation.scheduleSettledCheck(root);
            }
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

            const previousRunSubmissions = this.#activeRunSubmissions.get(id) ?? [];

            if (run !== undefined) {
                this.#busy.set(id, run.taskId);
                this.#activeRunSubmissions.set(
                    id,
                    run.inputs.map((subId) => String(subId)),
                );

                if (!wasBusy) {
                    this.#runAt.set(id, Date.now());
                }

                this.#readRunStart(id, run, entryTimes);
            } else {
                this.#busy.delete(id);
                this.#activeRunSubmissions.delete(id);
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

                    // Persist durable terminal outcome for peerOrigin root sessions (7d / 500 per link).
                    const peerOrigin = this.#sessions[String(id)]?.peerOrigin;

                    if (
                        peerOrigin !== undefined &&
                        this.#sessions[String(id)]?.pip === undefined &&
                        this.#peerRunOutcomes !== undefined
                    ) {
                        const details = settledDetailsNow.get(id) ?? [];
                        const subIds =
                            previousRunSubmissions.length > 0
                                ? previousRunSubmissions
                                : details.map((item) => String(item.id));
                        let answerEntryId: number | undefined;
                        let lastInputEntryId: number | undefined;

                        for (const item of details) {
                            if (item.answer !== undefined) {
                                answerEntryId =
                                    answerEntryId === undefined
                                        ? item.answer
                                        : Math.max(answerEntryId, item.answer);
                            }

                            if (item.entry !== undefined) {
                                lastInputEntryId =
                                    lastInputEntryId === undefined
                                        ? item.entry
                                        : Math.max(lastInputEntryId, item.entry);
                            }
                        }

                        const isPeerAttributed =
                            subIds.length > 0 &&
                            subIds.every((subStr) => {
                                const subNum = Number(subStr);
                                const detailReq = details.find((d) => d.id === subNum)?.requestId;
                                const reqId = detailReq ?? this.attribution.requestIdOf(subNum);
                                const parsed = requestPerson(reqId);

                                return parsed?.peer === true && parsed.linkId === peerOrigin.linkId;
                            });

                        this.#peerRunOutcomes.scheduleRecordRunEnded({
                            sessionId: Number(id),
                            linkId: peerOrigin.linkId,
                            outcome,
                            submissionIds: subIds,
                            ...(answerEntryId === undefined ? {} : { answerEntryId }),
                            ...(lastInputEntryId === undefined ? {} : { lastInputEntryId }),
                            ...(stop === undefined ? {} : { stopBy: stop.by }),
                            isPeerAttributed,
                        });
                    }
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

                    this.delegation.noteWorkerRunning(String(id));
                }

                sessionsChanged = true;
                this.alerts.runChanged(id, busy, failure, outcome === "aborted");

                if (!busy) {
                    this.surfacePending.free(id);
                    this.spend.runEnded(id);
                    // No request follows the last tool call of a run that ended or was stopped (PiP's runs too).
                    this.cacheKeeper.runEnded(Number(id));
                    this.pipCompaction.runEnded(id);
                    this.delegation.scheduleSettledCheck(id);
                    const root = this.rootOf(id);

                    if (root !== id) {
                        this.delegation.scheduleSettledCheck(root);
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

            for (const key of Object.keys(before)) {
                if (!Object.hasOwn(this.#sessions, key)) {
                    const num = Number(key);

                    this.#steps.delete(num as unknown as ConversationId);
                    this.seen.forgetSession(num);
                }
            }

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
                const items = (value as { items?: Record<string, Surface> } | null)?.items;

                this.alerts.announceSurfaces(id, items);
                this.surfacePending.note(id, items);

                // A card Pi waits on needs a person, as a call waiting for approval does.
                if (this.#noteCards(id, items)) {
                    sessionsChanged = true;
                }

                this.delegation.scheduleSettledCheck(id);
                const root = this.rootOf(id);

                if (root !== id) {
                    this.delegation.scheduleSettledCheck(root);
                }
            } else if (kind === SubagentsDoc.definition.kind) {
                this.#noteSubagents(id, value as SubagentsValue | null);
                // The list counts each session's subagents, and the board lists them.
                sessionsChanged = true;
                this.delegation.scheduleSettledCheck(id);
                const root = this.rootOf(id);

                if (root !== id) {
                    this.delegation.scheduleSettledCheck(root);
                }
            } else if (kind === DelegationDoc.definition.kind) {
                if (this.#noteDelegation(id, value as DelegationState | null)) {
                    sessionsChanged = true;
                }

                this.delegation.scheduleSettledCheck(id);
                const root = this.rootOf(id);

                if (root !== id) {
                    this.delegation.scheduleSettledCheck(root);
                }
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
                const conversationId = Number(key);

                this.#peerEvents?.recordSessionRemoved(
                    this.#peerRemovedSessionSubject(
                        conversationId as unknown as ConversationId,
                        meta,
                    ),
                );
                this.events.emit("session.removed", { conversationId });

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
            (provider.unavailable !== undefined && typeof provider.unavailable !== "function") ||
            (provider.describe !== undefined && typeof provider.describe !== "function") ||
            (provider.maySteer !== undefined && typeof provider.maySteer !== "function") ||
            (provider.workspaceAccess !== undefined &&
                typeof provider.workspaceAccess !== "function") ||
            (provider.workspaceWriteCapabilities !== undefined &&
                typeof provider.workspaceWriteCapabilities !== "function") ||
            (provider.workspaceGeneration !== undefined &&
                typeof provider.workspaceGeneration !== "function") ||
            (provider.shutdown !== undefined && typeof provider.shutdown !== "function")
        ) {
            throw new Error("Invalid workspace provider registration");
        }

        const key = scheme.toLowerCase();
        const token = Symbol(key);
        const seq = ++this.#workspaceProviderSeq;
        const registrations = this.#workspaceProviders.get(key) ?? [];

        registrations.push({ token, seq, provider });
        this.#workspaceProviders.set(key, registrations);
        this.workspace.invalidateRemoteScheme(key);
        this.refreshViews();

        return () => {
            const live = this.#workspaceProviders.get(key);
            const index = live?.findIndex((entry) => entry.token === token) ?? -1;

            if (index >= 0) {
                live!.splice(index, 1);

                if (live!.length === 0) {
                    this.#workspaceProviders.delete(key);
                }

                this.workspace.invalidateRemoteScheme(key);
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
                : `The extension for ${scheme}:// workspaces is off or not installed. The owner can turn it on in Menu → Extensions.`;
        }

        return typeof provider.unavailable === "function" ? provider.unavailable(cwd) : undefined;
    }

    /**
     * Whether `cwd` belongs to an isolated sandbox workspace. Workspace providers are isolated by default unless they
     * set `isolated: false`; unregistered URI schemes also fail closed as isolated so disabling or reloading a provider
     * never exposes host tools.
     */
    isIsolatedWorkspace(cwd: string): boolean {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return false;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        return provider === undefined || provider.isolated !== false;
    }

    /**
     * Synchronous validated description of a workspace address from its active provider, or undefined for local
     * folders, missing providers, missing hooks, throws, or invalid return values.
     */
    describeWorkspace(cwd: string): { platform?: string; displayPath: string } | undefined {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return undefined;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        if (provider?.describe === undefined) {
            return undefined;
        }

        let raw: unknown;

        try {
            raw = provider.describe(cwd);
        } catch {
            return undefined;
        }

        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return undefined;
        }

        const record = raw as Record<string, unknown>;
        const displayPath = record.displayPath;

        if (
            typeof displayPath !== "string" ||
            displayPath.trim().length === 0 ||
            displayPath.length > MAX_DESCRIBE_PATH ||
            DESCRIBE_DISALLOWED.test(displayPath)
        ) {
            return undefined;
        }

        const platform = record.platform;

        if (platform !== undefined) {
            if (
                typeof platform !== "string" ||
                platform.trim().length === 0 ||
                platform.length > MAX_DESCRIBE_PLATFORM ||
                DESCRIBE_DISALLOWED.test(platform)
            ) {
                return undefined;
            }

            return { displayPath, platform };
        }

        return { displayPath };
    }

    /**
     * Registration token of the active workspace provider for `cwd`, or undefined for local
     * folders or unregistered schemes. Changes whenever a provider is unregistered or replaced.
     */
    workspaceProviderToken(cwd: string): symbol | undefined {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return undefined;
        }

        return this.#workspaceProviders.get(scheme)?.at(-1)?.token;
    }

    /**
     * Opaque, synchronous generation token combining the active provider registration sequence and
     * any provider-supplied machine/trust generation (`workspaceGeneration`). Never performs
     * network I/O; returns `undefined` when unavailable or when a provider's generation check fails
     * closed.
     */
    workspaceGeneration(cwd: string): string | undefined {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return undefined;
        }

        const entry = this.#workspaceProviders.get(scheme)?.at(-1);

        if (entry === undefined || this.workspaceUnavailable(cwd) !== undefined) {
            return undefined;
        }

        if (typeof entry.provider.workspaceGeneration !== "function") {
            return `p${entry.seq}`;
        }

        let raw: unknown;

        try {
            raw = entry.provider.workspaceGeneration(cwd);
        } catch {
            return undefined;
        }

        if (
            typeof raw !== "string" ||
            raw.length === 0 ||
            raw.length > 128 ||
            DESCRIBE_DISALLOWED.test(raw)
        ) {
            return undefined;
        }

        return `p${entry.seq}:${raw}`;
    }

    /**
     * Synchronous declaration of which bounded write operations the active provider opts into for
     * `cwd`, or `undefined` when absent, unavailable, or none are opted in.
     */
    workspaceWriteCapabilities(cwd: string): WorkspaceWriteCapabilities | undefined {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return undefined;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        if (
            provider === undefined ||
            typeof provider.workspaceAccess !== "function" ||
            typeof provider.workspaceWriteCapabilities !== "function" ||
            this.workspaceUnavailable(cwd) !== undefined
        ) {
            return undefined;
        }

        let raw: unknown;

        try {
            raw = provider.workspaceWriteCapabilities(cwd);
        } catch {
            return undefined;
        }

        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return undefined;
        }

        const candidate = raw as Record<string, unknown>;
        const revertChange = candidate.revertChange === true;
        const switchLocalBranch = candidate.switchLocalBranch === true;
        const uploadFile = candidate.uploadFile === true;

        if (!revertChange && !switchLocalBranch && !uploadFile) {
            return undefined;
        }

        return { revertChange, switchLocalBranch, uploadFile };
    }

    /**
     * Whether the active workspace provider for `cwd` implements `workspaceAccess`.
     * Purely synchronous; performs no provider acquisition or network I/O.
     */
    hasWorkspaceAccessProvider(cwd: string): boolean {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return false;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        return typeof provider?.workspaceAccess === "function";
    }

    /**
     * On-demand read-only workspace access for a workspace URI from its active provider's
     * `workspaceAccess(cwd)` hook, or undefined for local folders, missing/unavailable providers,
     * providers without `workspaceAccess`, invalid return values, or throws. Never falls back to
     * local filesystem paths.
     */
    workspaceAccess(cwd: string): WorkspaceAccess | undefined {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return undefined;
        }

        if (this.workspaceUnavailable(cwd) !== undefined) {
            return undefined;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        if (provider?.workspaceAccess === undefined) {
            return undefined;
        }

        try {
            const access = provider.workspaceAccess(cwd);

            return isWorkspaceAccess(access) ? access : undefined;
        } catch {
            return undefined;
        }
    }

    /**
     * Whether `user` may steer a session working in `cwd`. A local folder: yes. A workspace address: what its provider's
     * `maySteer` says, and yes when the provider has none. When nobody can say (no provider is registered, or `maySteer`
     * throws), only the owner may: such a session runs nothing, and the owner must still be able to stop, tidy, and
     * archive it.
     */
    maySteerWorkspace(cwd: string, user: { id: string; role: string }): boolean {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return true;
        }

        const provider = this.#workspaceProviders.get(scheme)?.at(-1)?.provider;

        if (provider === undefined) {
            return user.role === "owner";
        }

        if (provider.maySteer === undefined) {
            return true;
        }

        try {
            return provider.maySteer(cwd, { id: user.id, role: user.role }) === true;
        } catch {
            return user.role === "owner";
        }
    }

    /** Whether a conversation (or its root session, for subagents) runs in an isolated sandbox workspace. */
    isIsolatedConversation(id: ConversationId): boolean {
        const root = this.rootOf(id);

        return (
            this.isIsolatedWorkspace(this.cwdOf(id)) ||
            (root !== id && this.isIsolatedWorkspace(this.cwdOf(root)))
        );
    }

    /** Machine/sandbox boundary (`<scheme>://<authority>`) of a conversation's root session, or undefined when local. */
    workspaceBoundaryOf(id: ConversationId): string | undefined {
        return workspaceBoundary(this.cwdOf(this.rootOf(id)));
    }

    /** Whether a conversation (or its root session, for subagents) runs in an `ssh://` workspace. */
    isSshConversation(id: ConversationId): boolean {
        const root = this.rootOf(id);

        return (
            this.workspaceScheme(this.cwdOf(id)) === "ssh" ||
            (root !== id && this.workspaceScheme(this.cwdOf(root)) === "ssh")
        );
    }

    /** Whether `request` is an SSH Lancet Guard approval (never an interactive `host.ask` form). */
    isSshGuardApproval(request: ApprovalRequest): boolean {
        return request.form === undefined && this.isSshConversation(request.conversationId);
    }

    /** Whether `user` may steer in a conversation's workspace (checking both the conversation and its root session). */
    maySteerConversation(id: ConversationId, user: { id: string; role: string }): boolean {
        const root = this.rootOf(id);

        return (
            this.maySteerWorkspace(this.cwdOf(id), user) &&
            (root === id || this.maySteerWorkspace(this.cwdOf(root), user))
        );
    }

    /**
     * Enforce a workspace boundary's steering or availability policy change (e.g. toggling
     * per-machine SSH guest steering, disabling/removing a machine, or host-key changes).
     * Prunes revoked queued/held inputs, aborts revoked active runs (including subagents) and
     * `!` shell tasks on that boundary without affecting authorized owner work or other machines,
     * and refreshes live views immediately.
     */
    async workspacePolicyChanged(boundary: string): Promise<void> {
        const normalized = workspaceBoundary(`${boundary}/`) ?? boundary.toLowerCase();
        const scheme = this.workspaceScheme(`${normalized}/`);
        const affected: ConversationId[] = [];

        for (const id of this.#agents.keys()) {
            if (
                workspaceBoundary(this.cwdOf(id)) === normalized ||
                this.workspaceBoundaryOf(id) === normalized
            ) {
                affected.push(id);
            }
        }

        if (scheme !== undefined) {
            this.workspace.invalidateRemoteScheme(scheme);
        }

        if (affected.length > 0) {
            await this.#cancelRevoked(affected, undefined, { live: true });
        }

        this.refreshViews();
    }

    /**
     * Why `user` cannot steer in conversation `id` due to its workspace policy (not their global role), or undefined.
     */
    workspaceSteerBlocked(id: ConversationId, user: User): string | undefined {
        if (user.role === "viewer") {
            return undefined;
        }

        return this.maySteerConversation(id, user) ? undefined : WORKSPACE_STEER_DENIED;
    }

    /**
     * Which attachments a conversation's workspace allows: local folders accept arbitrary files, available `ssh://`
     * sessions accept model-only images (stored on this server, never uploaded to the remote), and all other workspace
     * schemes accept none.
     */
    uploadMode(id: ConversationId, cwd = this.cwdOf(id)): "files" | "model-images" | "none" {
        const scheme = this.workspaceScheme(cwd);

        if (scheme === undefined) {
            return "files";
        }

        if (scheme === "ssh" && this.workspaceUnavailable(cwd) === undefined) {
            return "model-images";
        }

        return "none";
    }

    /** Which attachments `user` may upload in conversation `id`, accounting for role and workspace steering policy. */
    canUploadIn(
        id: ConversationId,
        user: User,
        cwd = this.cwdOf(id),
    ): "files" | "model-images" | "none" {
        if (user.role === "viewer" || !this.maySteerConversation(id, user)) {
            return "none";
        }

        const mode = this.uploadMode(id, cwd);

        if (mode === "model-images" && (user.role !== "owner" || user.sessions !== undefined)) {
            return "none";
        }

        return mode;
    }

    /** A workspace URI reaches a provider's machines and keys: they are the owner's. */
    requireWorkspaceOwner(user: User, cwd: string): void {
        if (
            (user.role !== "owner" || user.sessions !== undefined) &&
            this.workspaceScheme(cwd.trim()) !== undefined
        ) {
            throw new HttpError(403, "Only the owner can use a remote workspace.");
        }
    }

    async resolveCwd(cwd: string, signal?: AbortSignal): Promise<string> {
        signal?.throwIfAborted();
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
        this.seen.attached(client);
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
            admittedTokenHash: tab.admittedTokenHash ?? tab.user.tokenHash,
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
            this.canSee(person, id) &&
            this.maySteerConversation(id, person)
            ? person
            : undefined;
    }

    /**
     * Positive live unscoped-owner authority check for SSH tool execution (`remote-machines`
     * `beforeTool` and `remote_mcp`). Inspects active `LiveDoc.run.inputs` first so a stale
     * session author can never mask an unattributed, guest, scoped, or peer active input, while
     * preserving legitimate owner turns, owner subagents, and owner continuations.
     */
    async resolveSshToolAuthority(
        id: ConversationId,
        hookContext?: Context,
    ): Promise<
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
          }
    > {
        const ctx = hookContext ?? context;
        const root = this.rootOf(id);
        const meta = this.sessionMeta(root);

        if (meta === undefined) {
            return { ok: false, reason: "This remote SSH session no longer exists." };
        }

        if (meta.pip !== undefined) {
            return { ok: false, reason: "SSH remote tools are not available in PiP sessions." };
        }

        if (this.isPeerOriginConversation(id)) {
            return {
                ok: false,
                reason: "SSH remote tools are not available in peer-origin sessions.",
            };
        }

        const agent = await this.harness.snapshot(AgentDoc, id, ctx);
        const cwd = agent?.cwd ?? this.cwdOf(id);
        const rootAgent = root === id ? agent : await this.harness.snapshot(AgentDoc, root, ctx);
        const rootCwd = root === id ? cwd : (rootAgent?.cwd ?? this.cwdOf(root));

        if (this.workspaceScheme(cwd) !== "ssh" || this.workspaceScheme(rootCwd) !== "ssh") {
            return {
                ok: false,
                reason: "This tool is only available inside an SSH remote session.",
            };
        }

        const boundary = workspaceBoundary(cwd);
        const rootBoundary = workspaceBoundary(rootCwd);

        if (boundary === undefined || boundary !== rootBoundary) {
            return {
                ok: false,
                reason: "SSH remote tool boundary does not match the session's root machine.",
            };
        }

        const providerToken = this.workspaceProviderToken(cwd);

        if (providerToken === undefined) {
            return {
                ok: false,
                reason: "The SSH remote machines provider is not active.",
            };
        }

        if (this.attribution.activeExclusivePeerRun(id) !== undefined) {
            return {
                ok: false,
                reason: "Peer-requested turns cannot authorize SSH remote tools.",
            };
        }

        const live = await this.harness.snapshot(LiveDoc, id, ctx);

        if (live?.run === undefined) {
            return {
                ok: false,
                reason: "No active authorized owner run was found for this SSH remote session.",
            };
        }

        const inputs = live.run.inputs ?? [];

        if (inputs.length === 0) {
            return {
                ok: false,
                reason: "No attributed active owner input was found for this SSH remote session.",
            };
        }

        let activeOwner: User | undefined;

        for (const subId of inputs) {
            const subNum = Number(subId);
            const requestId =
                this.attribution.requestIdOf(subNum) ??
                (await (await this.harness.submission(subId, ctx))?.status(ctx))?.requestId;
            const person = requestPerson(requestId);

            if (person === undefined) {
                return {
                    ok: false,
                    reason: "An unattributed input cannot authorize SSH remote tool execution.",
                };
            }

            if (person.peer === true) {
                return {
                    ok: false,
                    reason: "Peer-requested turns cannot authorize SSH remote tool execution.",
                };
            }

            const candidate = this.config.userById(person.userId);

            if (
                candidate === undefined ||
                candidate.role !== "owner" ||
                candidate.sessions !== undefined ||
                this.steeringUser(id, candidate.id) === undefined
            ) {
                return {
                    ok: false,
                    reason: "Only the live unscoped owner can authorize SSH remote tool execution.",
                };
            }

            activeOwner = candidate;
        }

        if (activeOwner === undefined) {
            return {
                ok: false,
                reason: "No active authorized owner requester was found for this SSH remote session.",
            };
        }

        const currentRequester = this.attribution.requesterOf(id);

        if (isPeerPrincipalId(currentRequester)) {
            return {
                ok: false,
                reason: "Peer-requested turns cannot authorize SSH remote tool execution.",
            };
        }

        const ownerGeneration = createHash("sha256")
            .update(
                `${activeOwner.id}\0${activeOwner.role}\0${activeOwner.tokenHash}\0${activeOwner.sessions === undefined ? "unscoped" : activeOwner.sessions.join(",")}`,
            )
            .digest("hex");

        return {
            ok: true,
            ownerId: activeOwner.id,
            ownerName: activeOwner.name,
            ownerGeneration,
            providerToken,
            cwd,
            rootCwd,
            runTaskId: String(live.run.taskId),
        };
    }

    /**
     * Resolve whether a peer principal (`peer:<linkId>`) is currently authorized under its live
     * link ceiling, scope, session fence/reach, non-workspace check, and allowed model list to
     * continue running or keep queued work in `id`. Never returns a People `User`.
     */
    canPeerRunConversation(
        id: ConversationId,
        principalId: string | undefined,
        requiredScope?: PeerRequestOp,
        requiredRole?: PeerRequestRole,
    ): boolean {
        if (!isPeerPrincipalId(principalId)) {
            return false;
        }

        const service = this.peerService();

        if (service === undefined || service.storageFaulted) {
            return false;
        }

        const linkId = principalId!.slice(PEER_PRINCIPAL_PREFIX.length);
        const link = service.getIncomingLink(linkId);

        if (link === undefined) {
            return false;
        }

        const principal = createPeerPrincipal(link);
        const scopes: readonly PeerRequestOp[] =
            requiredScope !== undefined
                ? [requiredScope]
                : (() => {
                      const activeScopes = this.attribution.peerScopesOf(id);

                      return activeScopes.length > 0 ? activeScopes : ["message"];
                  })();
        const roles: readonly PeerRequestRole[] =
            requiredRole !== undefined
                ? [requiredRole]
                : (() => {
                      const activeRoles = this.attribution.peerRolesOf(id);

                      return activeRoles.length > 0 ? activeRoles : ["person"];
                  })();
        const root = this.rootOf(id);
        const subject = this.peerSessionSubject(root);

        for (const role of roles) {
            for (const scope of scopes) {
                if (
                    !evaluatePeerIncomingOperationAccess({
                        principal,
                        role,
                        operation: scope,
                        subject,
                    }).allowed
                ) {
                    return false;
                }
            }
        }

        if (root !== id && this.workspaceScheme(this.cwdOf(id)) !== undefined) {
            return false;
        }

        const agentModel = this.#agents.get(id)?.model;

        if (agentModel === undefined) {
            return false;
        }

        const modelSpec = `${agentModel.provider}/${agentModel.modelId}`;
        const available = this.models
            .getAvailableSnapshot()
            .map((model) => `${model.provider}/${model.id}`);

        return resolvePeerAllowedModels(principal.ceiling, available).includes(modelSpec);
    }

    /**
     * Capture the current active peer turn context for a local Lancet Guard ask on B.
     * Narrowly scoped to top-level peer turns; never widens `steeringUser` or `host.canSteer`.
     */
    capturePeerGuard(id: ConversationId): PeerGuardContext | undefined {
        if (this.rootOf(id) !== id) {
            return undefined;
        }

        const principalId = this.attribution.requesterOf(id);

        if (!isPeerPrincipalId(principalId)) {
            return undefined;
        }

        const scope = this.attribution.peerScopeOf(id);
        const role = this.attribution.peerRoleOf(id) ?? "person";
        const turnEntry = this.attribution.requesterEntryOf(id);

        if (scope === undefined || turnEntry === undefined) {
            return undefined;
        }

        const service = this.peerService();

        if (service === undefined || service.storageFaulted) {
            return undefined;
        }

        const linkId = principalId!.slice(PEER_PRINCIPAL_PREFIX.length);
        const link = service.getIncomingLink(linkId);

        if (link === undefined || !this.canPeerRunConversation(id, principalId, scope, role)) {
            return undefined;
        }

        return Object.freeze({
            principalId: principalId!,
            peerId: link.peerId,
            scope,
            role,
            turnEntry,
        });
    }

    /**
     * Verify that the originally captured peer link, pinned peer identity, scope, role, target
     * session, and active turn/payer are still authorized right now for a local Lancet Guard decision on B.
     */
    isPeerGuardAuthorized(id: ConversationId, pinned: PeerGuardContext | undefined): boolean {
        if (
            pinned === undefined ||
            this.rootOf(id) !== id ||
            !isPeerPrincipalId(pinned.principalId) ||
            (pinned.scope !== "start" && pinned.scope !== "message") ||
            (pinned.role !== undefined && pinned.role !== "person" && pinned.role !== "agent") ||
            !Number.isSafeInteger(pinned.turnEntry) ||
            pinned.turnEntry < 0 ||
            typeof pinned.peerId !== "string" ||
            pinned.peerId.length === 0
        ) {
            return false;
        }

        const pinnedRole: PeerRequestRole = pinned.role ?? "person";

        if (
            this.attribution.requesterOf(id) !== pinned.principalId ||
            this.attribution.peerScopeOf(id) !== pinned.scope ||
            (this.attribution.peerRoleOf(id) ?? "person") !== pinnedRole ||
            this.attribution.requesterEntryOf(id) !== pinned.turnEntry
        ) {
            return false;
        }

        const service = this.peerService();

        if (service === undefined || service.storageFaulted) {
            return false;
        }

        const linkId = pinned.principalId.slice(PEER_PRINCIPAL_PREFIX.length);
        const link = service.getIncomingLink(linkId);

        if (link === undefined) {
            return false;
        }

        try {
            if (!peerIdsEqual(link.peerId, pinned.peerId as PeerId)) {
                return false;
            }
        } catch {
            return false;
        }

        return this.canPeerRunConversation(id, pinned.principalId, pinned.scope, pinnedRole);
    }

    /**
     * True when `by` is currently authorized to continue running or keep queued work in `id`:
     * either a household People user (`steeringUser`), or an active peer link principal passing
     * `canPeerRunConversation`. Keeps `steeringUser` strictly People-only.
     */
    canRunAsRequester(
        id: ConversationId,
        by: string | undefined,
        peerScope?: PeerRequestOp,
    ): boolean {
        if (isPeerPrincipalId(by)) {
            return this.canPeerRunConversation(id, by, peerScope);
        }

        return this.steeringUser(id, by) !== undefined;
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

    /** Require steering rights both globally (not a viewer) and in conversation `id`'s workspace. */
    requireSteerIn(id: ConversationId, user: User): void {
        this.requireSteer(user);

        if (!this.maySteerConversation(id, user)) {
            throw new HttpError(403, WORKSPACE_STEER_DENIED);
        }
    }

    /** While take turns is on, only the driver sends to Pi or changes its settings. */
    async requireDriver(id: ConversationId, user: User, tx?: Tx): Promise<void> {
        this.requireSteerIn(id, user);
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
        const items = Object.values(doc?.items ?? {});
        const running = items.filter(
            (item) =>
                (item.status === "running" || item.status === "starting") &&
                (watched || this.background.alive(id, item)),
        ).length;
        const untold = items.filter(
            (item) => item.notify !== false && item.untold === true && item.toldAt === undefined,
        ).length;

        if (untold === 0) {
            this.#backgroundUntold.delete(id);
        } else {
            this.#backgroundUntold.set(id, untold);
        }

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

    /** Track pending delegation plan deadlines in a conversation and schedule auto-expiry. */
    #noteDelegation(id: ConversationId, doc: DelegationState | null | undefined): boolean {
        const deadlines = Object.values(doc?.plans ?? {})
            .filter((plan) => plan.status === "pending")
            .map((plan) => plan.expiresAt)
            .sort((a, b) => a - b);
        const prev = this.#pendingPlanDeadlines.get(id);
        const same =
            prev !== undefined &&
            prev.length === deadlines.length &&
            prev.every((value, idx) => value === deadlines[idx]);

        if (deadlines.length === 0) {
            this.#pendingPlanDeadlines.delete(id);
        } else {
            this.#pendingPlanDeadlines.set(id, deadlines);
        }

        this.#schedulePlanExpiry();

        if (same) {
            return false;
        }

        return true;
    }

    /** Whether `id` has at least one unexpired `pending` delegation plan right now. */
    #hasLivePendingPlan(id: ConversationId): boolean {
        const deadlines = this.#pendingPlanDeadlines.get(id);

        if (deadlines === undefined || deadlines.length === 0) {
            return false;
        }

        const now = this.now();

        return deadlines.some((expiresAt) => now <= expiresAt);
    }

    #schedulePlanExpiry(): void {
        clearTimeout(this.#planExpiryTimer);
        this.#planExpiryTimer = undefined;

        if (this.#closing !== undefined || this.#pendingPlanDeadlines.size === 0) {
            return;
        }

        let earliest: number | undefined;

        for (const deadlines of this.#pendingPlanDeadlines.values()) {
            const first = deadlines[0];

            if (first !== undefined && (earliest === undefined || first < earliest)) {
                earliest = first;
            }
        }

        if (earliest === undefined) {
            return;
        }

        const delay = Math.max(1, Math.min(earliest - this.now() + 1, 2_147_483_647));

        this.#planExpiryTimer = setTimeout(() => {
            this.#planExpiryTimer = undefined;
            void this.#expireOverduePlans();
        }, delay);
        this.#planExpiryTimer.unref();
    }

    async #expireOverduePlans(): Promise<void> {
        if (this.#closing !== undefined) {
            return;
        }

        const now = this.now();
        const overdue: ConversationId[] = [];

        for (const [id, deadlines] of this.#pendingPlanDeadlines) {
            if (deadlines.some((expiresAt) => now > expiresAt)) {
                overdue.push(id);
            }
        }

        for (const id of overdue) {
            if (this.#closing !== undefined) {
                return;
            }

            try {
                const expired = await this.delegation.expirePlans(id);

                if (expired.length > 0) {
                    this.delegation.scheduleSettledCheck(id);
                }
            } catch (error) {
                if (!this.isClosingError(error)) {
                    this.log(`delegation plan auto-expiry failed: ${describe(error)}`);
                }
            }
        }

        this.#schedulePlanExpiry();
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
        return this.#closingStarted || this.#closing !== undefined;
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

    /** Whether a session (or any of its subagents) currently waits on a tool approval, an open waiting card, or a pending delegation plan. */
    waitingForPerson(id: ConversationId): boolean {
        if (this.#hasLivePendingPlan(id)) {
            return true;
        }

        for (const approval of this.approvals.all()) {
            if (this.rootOf(approval.conversationId) === id) {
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

    /** Whether a conversation's last run ended with a recorded failure. */
    runFailed(id: ConversationId): boolean {
        return this.#failed.has(id);
    }

    /** Whether a conversation's last run was stopped (by lead, person, interrupt, spend, deadline, or access). */
    runStopped(id: ConversationId): boolean {
        return this.#stopped.has(id);
    }

    /**
     * Step 2 settled-idle predicate (B8): true ONLY when a conversation is not running a turn,
     * has no queued inbox items, no running or untold background tasks, no busy/queued/reporting/
     * active-reporter/courier subagents anywhere in its tree, and is not waiting for a person.
     */
    isSettledIdle(id: ConversationId): boolean {
        if (this.#busy.has(id)) {
            return false;
        }

        if (this.inboxCount(id) > 0) {
            return false;
        }

        if (this.backgroundCount(id) > 0 || (this.#backgroundUntold.get(id) ?? 0) > 0) {
            return false;
        }

        if (this.waitingForPerson(id)) {
            return false;
        }

        // Walk the conversation's subagent tree to ensure no helper is running, queued, reporting,
        // or still between Reporter conclusion and Courier delivery.
        const stack: ConversationId[] = [id];
        const visited = new Set<ConversationId>();

        while (stack.length > 0) {
            const current = stack.pop()!;

            if (visited.has(current)) {
                continue;
            }

            visited.add(current);

            if (this.#subagentActivity.has(current)) {
                return false;
            }

            const sub = this.#subagents.get(current);

            if (sub === undefined) {
                continue;
            }

            if (sub.reporting.size > 0) {
                return false;
            }

            for (const record of Object.values(sub.agents)) {
                const child = record.conversationId;

                if (
                    this.#busy.has(child) ||
                    this.inboxCount(child) > 0 ||
                    this.backgroundCount(child) > 0 ||
                    (this.#backgroundUntold.get(child) ?? 0) > 0 ||
                    this.#hasLivePendingPlan(child)
                ) {
                    return false;
                }

                stack.push(child);
            }
        }

        return true;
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

        if (
            startMeta === undefined ||
            startMeta.pip !== undefined ||
            (user.sessions !== undefined && !user.sessions.includes(String(start)))
        ) {
            return [];
        }

        const visible = (id: number): boolean => {
            const key = String(id);
            const meta = this.#sessions[key];

            return (
                meta !== undefined &&
                meta.pip === undefined &&
                (user.sessions === undefined || user.sessions.includes(key))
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

        const rawDoc = doc as
            | (SubagentsValue & { reporters?: Record<string, unknown>; courier?: unknown })
            | null
            | undefined;
        const hasReporters =
            rawDoc?.reporters !== undefined && Object.keys(rawDoc.reporters).length > 0;
        const hasCourier = rawDoc?.courier !== undefined;
        const hasReporting = reportingOf(doc).size > 0;

        if (hasReporters || hasCourier || hasReporting) {
            this.#subagentActivity.add(id);
        } else {
            this.#subagentActivity.delete(id);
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
                          peersEnabled: this.peersEnabled,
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
        const waiting = new Set(
            this.approvals.all().map((approval) => String(this.rootOf(approval.conversationId))),
        );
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
        const subagents = this.#subagentsBySession();
        const asks = this.#oldestAsks();
        const spentBySession = this.spend.spentBySession();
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
                const { fromPi: _fromPi, linkedFrom, step: _step, ...shown } = meta;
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
                    ...(step === undefined ? {} : { step }),
                    busy,
                    waiting: waiting.has(id) || card !== undefined,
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
                    ...(backgroundQueued > 0 ? { backgroundQueued } : {}),
                    ...(spent >= 0.01 ? { spend: Math.round(spent * 100) / 100 } : {}),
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

    isCompacting(id: ConversationId): boolean {
        return this.#compacting.has(id);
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

    /** Captured active run task per busy conversation (`LiveDoc.run.taskId`). */
    busyRuns(): ReadonlyMap<ConversationId, TaskId> {
        return this.#busy;
    }

    /** Captured active run task id for `id`, if a run is currently going. */
    busyRunTask(id: ConversationId): TaskId | undefined {
        return this.#busy.get(id);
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
    async conversation(id: ConversationId, readContext: Context = context): Promise<Conversation> {
        const conversation = await this.harness.conversation(id, readContext);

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

        if (!this.maySteerConversation(request.conversationId, user)) {
            return WORKSPACE_STEER_DENIED;
        }

        if (request.requestedBy === undefined) {
            return "Nobody is known to have asked for this call. It can only be declined.";
        }

        const peerGuard = this.approvals.peerGuardFor(request);

        if (peerGuard !== undefined) {
            if (request.form !== undefined || request.ownerOnly === true) {
                return "Peer-requested turns cannot use interactive forms or owner-only prompts.";
            }

            if (
                request.requestedBy !== peerGuard.principalId ||
                !this.isPeerGuardAuthorized(request.conversationId, peerGuard)
            ) {
                return "The peer link that requested this call is no longer authorized here.";
            }

            if (
                user.role !== "owner" ||
                this.config.userById(user.id)?.role !== "owner" ||
                !this.canSee(user, request.conversationId)
            ) {
                return "Only the owner can allow a peer-requested call.";
            }

            return undefined;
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

        if (
            (request.ownerOnly === true || this.isSshGuardApproval(request)) &&
            (user.role !== "owner" ||
                user.sessions !== undefined ||
                this.config.userById(user.id)?.role !== "owner" ||
                this.config.userById(user.id)?.sessions !== undefined)
        ) {
            return "Only the owner can allow this call.";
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
        options?: { readonly actor?: "human" | "agent" },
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

        this.requireSteerIn(request.conversationId, current);

        if (this.isSshGuardApproval(request)) {
            if (options?.actor === "agent") {
                throw new HttpError(
                    403,
                    "Only the human owner can decide Lancet Guard requests on an SSH machine.",
                );
            }

            if (current.role !== "owner" || current.sessions !== undefined) {
                throw new HttpError(
                    403,
                    allow
                        ? "Only the owner can allow this call."
                        : "Only the owner can decide Lancet Guard requests on an SSH machine.",
                );
            }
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
                    const decisions = await tx.doc(DecisionsDoc, conversationId);

                    decisions.calls[callId] = {
                        allow,
                        by: user.name,
                        userId: user.id,
                        at: Date.now(),
                        ...(request.form === undefined ? {} : { ask: true as const }),
                    };

                    if (decisions.peerIntents !== undefined) {
                        for (const [challenge, intent] of Object.entries(decisions.peerIntents)) {
                            if (intent.approvalId === request.id || intent.callId === callId) {
                                delete decisions.peerIntents[challenge];
                            }
                        }

                        if (Object.keys(decisions.peerIntents).length === 0) {
                            delete decisions.peerIntents;
                        }
                    }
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
        options?: { readonly live?: boolean },
    ): Promise<void> {
        const scope = new Set(conversations);
        const queues = this.commands.pruneQueued(scope, personId, options);
        const busyInScope = new Map([...this.#busy].filter(([id]) => scope.has(id)));
        const revoked = new Set(this.attribution.revokedRuns(busyInScope, personId));
        const who = personId === undefined ? undefined : this.config.userById(personId)?.name;
        const stops = [...busyInScope]
            .filter(([, task]) => revoked.has(task))
            .map(async ([id, task]) => {
                await this.noteStop(
                    id,
                    { by: "access", ...(who === undefined ? {} : { who }) },
                    task,
                );
                await this.harness.abortTask(task, context);
                void this.promoteSurvivingInbox(id, task);
            });

        await Promise.all([
            queues,
            this.shell.abortRevoked(scope, personId),
            this.surfacePending.cancelRevoked(personId, scope),
            ...stops,
        ]);
    }

    /** Whether conversation `id` currently has queued peer inputs in `PeerQueueDoc`. */
    hasPeerQueued(id: ConversationId): boolean {
        return this.#peerQueued.has(id);
    }

    /** Conversations currently holding queued peer inputs in `PeerQueueDoc`. */
    peerQueuedConversations(): readonly ConversationId[] {
        return [...this.#peerQueued];
    }

    /**
     * Promote surviving local `InboxDoc` items after a captured run task was aborted by spend or
     * revocation (since `abortTask` does not run Pi Durable's `applyBoundary`). Defers until
     * `#open()` resumes the harness so startup recovery never resumes scheduling early.
     */
    async promoteSurvivingInbox(id: ConversationId, afterTask?: TaskId): Promise<void> {
        if (this.#closing !== undefined) {
            return;
        }

        if (!this.#resumed) {
            this.#pendingPromotions.push({
                id,
                ...(afterTask === undefined ? {} : { task: afterTask }),
            });

            return;
        }

        if (afterTask !== undefined) {
            await this.harness.waitForTask(afterTask, context).catch(() => {});
        }

        if (this.#closing !== undefined) {
            return;
        }

        await promoteSurvivingInbox(this, id).catch((error: unknown) => {
            if (!this.isClosingError(error)) {
                this.#log(`could not promote surviving inbox ${String(id)}: ${describe(error)}`);
            }
        });
    }

    /** Bounded durable peer queue caps for this app instance. */
    peerQueueLimits(): PeerQueueLimits {
        return this.#peerQueueLimits;
    }

    /** Wait for any currently tracked asynchronous B-side peer lifecycle cleanup to settle. */
    async flushPeerLifecycle(): Promise<void> {
        while (this.#peerLifecycleOps.size > 0) {
            await Promise.allSettled([...this.#peerLifecycleOps]);
        }
    }

    /**
     * Install the irrevocable fail-closed provider dispatch veto directly on `ModelRuntime`:
     * even when Pi Durable's `hooks.each` swallows a `beforeRequest` failure, or `abortTask` is
     * delayed/failed, or authority changes while waiting in `LimitGate`, forbidden provider calls
     * throw synchronously before reaching the underlying provider.
     */
    #installProviderDispatchVeto(models: ModelRuntime, includeDeferred: boolean): void {
        const underlyingStream = models.streamSimple.bind(models);

        models.streamSimple = (model, transcriptContext, options) => {
            this.#assertProviderDispatchAllowed(model, options, "request");

            return underlyingStream(model, transcriptContext, options);
        };

        if (includeDeferred) {
            const underlyingFetchDeferred = models.fetchDeferred.bind(models);

            models.fetchDeferred = (model, handle, options) => {
                this.#assertProviderDispatchAllowed(model, options, "poll");

                return underlyingFetchDeferred(model, handle, options);
            };
        }
    }

    #assertProviderDispatchAllowed(
        model: Model<Api>,
        options: { readonly signal?: AbortSignal; readonly telemetry?: unknown } | undefined,
        phase: "request" | "poll",
    ): void {
        const signal = options?.signal;

        if (signal?.aborted) {
            throw new Error("Provider request aborted before dispatch.");
        }

        const telemetry = options?.telemetry;
        const spanInfo =
            telemetry !== undefined && typeof telemetry === "object" && telemetry !== null
                ? this.#generationPhaseSpans.get(telemetry)
                : undefined;

        if (phase === "request") {
            const permit = signal === undefined ? undefined : this.#dispatchPermits.get(signal);

            if (spanInfo?.phase === "request" && permit === undefined) {
                throw new Error(
                    "Provider request vetoed: missing generation authorization permit.",
                );
            }

            if (permit === undefined) {
                return;
            }

            if (permit.status !== "allowed") {
                void this.promoteSurvivingInbox(permit.conversationId, permit.taskId);

                throw new Error(
                    permit.status === "denied"
                        ? permit.reason
                        : "Provider request vetoed before authorization completed.",
                );
            }

            if (permit.kind === "peer") {
                const denial = this.#recheckAllowedPeerPermitSync(permit, model);

                if (denial !== undefined) {
                    if (signal !== undefined) {
                        this.#dispatchPermits.set(signal, {
                            status: "denied",
                            conversationId: permit.conversationId,
                            taskId: permit.taskId,
                            reason: denial,
                        });
                    }

                    void this.#stopUnauthorizedGeneration(
                        permit.conversationId,
                        permit.taskId,
                        denial,
                        permit.principalId,
                    ).catch(() => {});
                    void this.promoteSurvivingInbox(permit.conversationId, permit.taskId);

                    throw new Error(denial);
                }

                return;
            }

            for (const requesterId of permit.requesters) {
                if (this.steeringUser(permit.conversationId, requesterId) === undefined) {
                    const reason =
                        "Provider request vetoed: the person who requested this turn can no longer steer this session.";

                    if (signal !== undefined) {
                        this.#dispatchPermits.set(signal, {
                            status: "denied",
                            conversationId: permit.conversationId,
                            taskId: permit.taskId,
                            reason,
                        });
                    }

                    void this.#stopUnauthorizedGeneration(
                        permit.conversationId,
                        permit.taskId,
                        reason,
                        undefined,
                    ).catch(() => {});
                    void this.promoteSurvivingInbox(permit.conversationId, permit.taskId);

                    throw new Error(reason);
                }
            }

            const localSpendWhy = this.spend.heldBack(permit.conversationId, permit.payer);

            if (localSpendWhy !== undefined) {
                const reason = `Provider request vetoed: ${localSpendWhy}.`;

                if (signal !== undefined) {
                    this.#dispatchPermits.set(signal, {
                        status: "denied",
                        conversationId: permit.conversationId,
                        taskId: permit.taskId,
                        reason,
                    });
                }

                void this.spend
                    .stopOverLimitTask(permit.conversationId, permit.taskId, localSpendWhy)
                    .catch(() => {});
                void this.promoteSurvivingInbox(permit.conversationId, permit.taskId);

                throw new Error(reason);
            }

            return;
        }

        // Deferred poll (`models.fetchDeferred`): verify active peer authority before polling provider.
        if (spanInfo?.phase !== "poll") {
            return;
        }

        let targetCid: ConversationId | undefined;
        let targetTaskId: TaskId | undefined;

        for (const [cid, taskId] of this.#busy) {
            if (Number(taskId) === spanInfo.taskId) {
                targetCid = cid;
                targetTaskId = taskId;
                break;
            }
        }

        if (targetCid === undefined || targetTaskId === undefined) {
            return;
        }

        const requester = this.attribution.requesterOf(targetCid);

        if (!isPeerPrincipalId(requester)) {
            if (requester !== undefined && this.steeringUser(targetCid, requester) === undefined) {
                const reason =
                    "The person who requested this turn can no longer steer this session.";

                void this.#stopUnauthorizedGeneration(
                    targetCid,
                    targetTaskId,
                    reason,
                    undefined,
                ).catch(() => {});
                void this.promoteSurvivingInbox(targetCid, targetTaskId);

                throw new Error(reason);
            }

            return;
        }

        let allowed = false;
        let reason =
            "The peer link that requested this turn is no longer authorized to poll the model provider.";

        try {
            const service = this.peerService();
            const spendWhy = this.spend.heldBack(targetCid, requester);

            if (spendWhy !== undefined) {
                reason = `Deferred poll vetoed: ${spendWhy}.`;
            } else if (
                this.peersEnabled &&
                service !== undefined &&
                !service.storageFaulted &&
                this.canPeerRunConversation(targetCid, requester)
            ) {
                allowed = true;
            }
        } catch {
            allowed = false;
            reason = "Deferred poll vetoed due to peer authorization fault.";
        }

        if (!allowed) {
            void this.#stopUnauthorizedGeneration(targetCid, targetTaskId, reason, requester).catch(
                () => {},
            );
            void this.promoteSurvivingInbox(targetCid, targetTaskId);

            throw new Error(reason);
        }
    }

    #recheckAllowedPeerPermitSync(
        permit: Extract<GenerationDispatchPermit, { status: "allowed"; kind: "peer" }>,
        model: Model<Api>,
    ): string | undefined {
        try {
            if (!this.peersEnabled) {
                return "Peer dispatch vetoed: Peers are disabled.";
            }

            const service = this.peerService();

            if (
                service === undefined ||
                service !== permit.service ||
                service.storageFaulted ||
                service.generation !== permit.generation ||
                service.linkPolicyGeneration(permit.linkId) !== permit.linkPolicyGeneration
            ) {
                return "Peer dispatch vetoed: peer link state changed before provider dispatch.";
            }

            const link = service.getIncomingLink(permit.linkId);

            if (link === undefined || !peerIdsEqual(link.peerId, permit.callerPeerId)) {
                return "Peer dispatch vetoed: peer link is no longer active.";
            }

            const authorized = permit.ops.every((op) =>
                this.canPeerRunConversation(
                    permit.conversationId,
                    permit.principalId,
                    op,
                    permit.role,
                ),
            );

            if (!authorized) {
                return "Peer dispatch vetoed: peer link is no longer authorized for this session.";
            }

            const modelSpec = `${model.provider}/${model.id}`;
            const available = this.models
                .getAvailableSnapshot()
                .map((entry) => `${entry.provider}/${entry.id}`);

            if (!resolvePeerAllowedModels(link.ceiling, available).includes(modelSpec)) {
                return "Peer dispatch vetoed: model is no longer allowed for this peer link.";
            }

            const spendWhy = this.spend.heldBack(permit.conversationId, permit.principalId);

            if (spendWhy !== undefined) {
                return `Peer dispatch vetoed: ${spendWhy}.`;
            }

            return undefined;
        } catch {
            return "Peer dispatch vetoed: peer authorization failed closed.";
        }
    }

    /**
     * Enforce peer payer isolation, live peer authorization/revocation, and B-observed spend limits
     * right before `GenerationTask` dispatches a provider request (`streamResponse`). Always binds
     * a fail-closed permit onto `hookContext.abortSignal` BEFORE awaiting so delayed/failed aborts
     * or storage faults can never reach the provider.
     */
    async #guardGenerationBeforeRequest(
        id: ConversationId,
        taskId: TaskId,
        hookContext: Context,
    ): Promise<void> {
        const signal = hookContext.abortSignal;

        if (signal !== undefined) {
            this.#dispatchPermits.set(signal, { status: "pending", conversationId: id, taskId });
        }

        const deny = async (reason: string, aborting: Promise<void>): Promise<never> => {
            if (signal !== undefined) {
                this.#dispatchPermits.set(signal, {
                    status: "denied",
                    conversationId: id,
                    taskId,
                    reason,
                });
            }

            return this.#abortTaskBeforeRequest(aborting, reason, hookContext, id, taskId);
        };

        try {
            const live = await this.harness.snapshot(LiveDoc, id, hookContext);
            const inputs = live?.run?.inputs ?? [];
            const peerOpsByPrincipal = new Map<string, Set<PeerRequestOp>>();
            const peerRolesByPrincipal = new Map<string, Set<PeerRequestRole>>();
            let hasLocal = false;
            let localPayer: string | undefined;
            const localRequesters = new Set<string>();

            for (const subId of inputs) {
                const subNum = Number(subId);
                const requestId =
                    this.attribution.requestIdOf(subNum) ??
                    (await (await this.harness.submission(subId, hookContext))?.status(hookContext))
                        ?.requestId;
                const person = requestPerson(requestId);

                if (person?.peer === true) {
                    const ops = peerOpsByPrincipal.get(person.userId) ?? new Set<PeerRequestOp>();
                    const roles =
                        peerRolesByPrincipal.get(person.userId) ?? new Set<PeerRequestRole>();

                    ops.add(person.peerOp);
                    roles.add(person.peerRole);
                    peerOpsByPrincipal.set(person.userId, ops);
                    peerRolesByPrincipal.set(person.userId, roles);
                } else {
                    hasLocal = true;

                    if (person !== undefined) {
                        localPayer = person.userId;
                        localRequesters.add(person.userId);
                    }
                }
            }

            // Fail closed if mixed payer authorities ever enter the same GenerationTask run.
            if (peerOpsByPrincipal.size > 1 || (peerOpsByPrincipal.size === 1 && hasLocal)) {
                const reason = "Mixed payer inputs cannot share a model request.";

                await deny(reason, this.#stopUnauthorizedGeneration(id, taskId, reason, undefined));
            }

            if (peerOpsByPrincipal.size === 1) {
                const [firstPeer] = peerOpsByPrincipal.entries();
                const [principalId, ops] = firstPeer!;
                const roles = peerRolesByPrincipal.get(principalId) ?? new Set<PeerRequestRole>();

                if (roles.size !== 1) {
                    const reason =
                        "Mixed person and agent peer inputs cannot share a model request.";

                    await deny(
                        reason,
                        this.#stopUnauthorizedGeneration(id, taskId, reason, principalId),
                    );
                }

                const [role] = roles;
                const linkId = principalId.slice(PEER_PRINCIPAL_PREFIX.length);
                const service = this.peerService();
                const link =
                    this.peersEnabled && service !== undefined && !service.storageFaulted
                        ? service.getIncomingLink(linkId)
                        : undefined;
                const authorized =
                    link !== undefined &&
                    [...ops].every((op) => this.canPeerRunConversation(id, principalId, op, role));

                if (!authorized || service === undefined || link === undefined) {
                    const reason =
                        "The peer link that requested this turn is no longer authorized to run in this session.";

                    await deny(
                        reason,
                        this.#stopUnauthorizedGeneration(id, taskId, reason, principalId),
                    );
                }

                const spendWhy = this.spend.heldBack(id, principalId);

                if (spendWhy !== undefined) {
                    await deny(
                        `Aborted due to spend limit: ${spendWhy}`,
                        this.spend.stopOverLimitTask(id, taskId, spendWhy),
                    );
                }

                if (signal !== undefined) {
                    this.#dispatchPermits.set(signal, {
                        status: "allowed",
                        kind: "peer",
                        conversationId: id,
                        taskId,
                        linkId,
                        principalId,
                        callerPeerId: link!.peerId,
                        role: role!,
                        ops: [...ops],
                        service: service!,
                        generation: service!.generation,
                        linkPolicyGeneration: service!.linkPolicyGeneration(linkId),
                    });
                }

                return;
            }

            if (localRequesters.size === 0) {
                const currentRequester = this.attribution.requesterOf(id);

                if (currentRequester !== undefined && !isPeerPrincipalId(currentRequester)) {
                    localRequesters.add(currentRequester);
                }
            }

            for (const requesterId of localRequesters) {
                if (this.steeringUser(id, requesterId) === undefined) {
                    const reason =
                        "The person who requested this turn can no longer steer this session.";

                    await deny(
                        reason,
                        this.#stopUnauthorizedGeneration(id, taskId, reason, undefined),
                    );
                }
            }

            const effectiveLocalPayer = localPayer ?? this.spend.payer(id);
            const spendWhy = this.spend.heldBack(id, effectiveLocalPayer);

            if (spendWhy !== undefined) {
                await deny(
                    `Aborted due to spend limit: ${spendWhy}`,
                    this.spend.stopOverLimitTask(id, taskId, spendWhy),
                );
            }

            if (signal !== undefined) {
                this.#dispatchPermits.set(signal, {
                    status: "allowed",
                    kind: "local",
                    conversationId: id,
                    taskId,
                    payer: effectiveLocalPayer,
                    requesters: [...localRequesters],
                });
            }
        } catch (error) {
            if (signal !== undefined && this.#dispatchPermits.get(signal)?.status !== "denied") {
                const reason = "Authorization check failed before provider dispatch.";

                this.#dispatchPermits.set(signal, {
                    status: "denied",
                    conversationId: id,
                    taskId,
                    reason,
                });
                void this.#stopUnauthorizedGeneration(id, taskId, reason, undefined).catch(
                    () => {},
                );
            }

            throw error;
        }
    }

    async #stopUnauthorizedGeneration(
        id: ConversationId,
        taskId: TaskId,
        note: string,
        revokedPeerPrincipalId: string | undefined,
    ): Promise<void> {
        await this.noteStop(id, { by: "access", note }, taskId).catch(() => {});

        if (revokedPeerPrincipalId !== undefined && this.hasPeerQueued(id)) {
            await this.commands.pruneQueued([id], revokedPeerPrincipalId).catch(() => {});
        }

        try {
            await this.harness.abortTask(taskId, context);
        } finally {
            void this.promoteSurvivingInbox(id, taskId);
        }
    }

    async #abortTaskBeforeRequest(
        aborting: Promise<void>,
        reason: string,
        hookContext: Context,
        id: ConversationId,
        taskId: TaskId,
    ): Promise<never> {
        const signal = hookContext.abortSignal;

        if (signal?.aborted) {
            throw signal.reason ?? new Error(reason);
        }

        // Never leave `aborting` rejections unhandled; even if `abortTask` is delayed or fails and
        // Pi Durable's `hooks.each` swallows the throw, `#installProviderDispatchVeto` irrevocably
        // blocks the provider call on the denied permit bound to `signal`.
        await new Promise<void>((resolve) => {
            let settled = false;
            let fallback: NodeJS.Timeout | undefined;

            const finish = () => {
                if (settled) {
                    return;
                }

                settled = true;
                clearTimeout(fallback);
                signal?.removeEventListener("abort", onAbort);
                resolve();
            };

            const onAbort = () => finish();

            signal?.addEventListener("abort", onAbort, { once: true });
            fallback = setTimeout(() => finish(), 50);
            fallback.unref?.();

            void aborting.then(
                () => {
                    if (signal === undefined || signal.aborted) {
                        finish();
                    }
                },
                (error: unknown) => {
                    if (!this.isClosingError(error)) {
                        this.#log(
                            `could not abort unauthorized generation task ${String(taskId)} in ${String(id)}: ${describe(error)}`,
                        );
                    }

                    finish();
                },
            );
        });

        throw signal?.reason ?? new Error(reason);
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
        this.#peerExternalServeDiscovery.invalidate();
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
        this.seen.forget(userId);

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

            // Re-push the open room view so per-client capabilities (such as workspaceRead and
            // remote branch) update immediately when a user's role or scope changes.
            if (client.conversationId !== undefined) {
                const pendingRoom = this.#rooms.get(client.conversationId);

                if (pendingRoom !== undefined) {
                    void pendingRoom.then(
                        (room) => {
                            if (room.clients.has(client)) {
                                room.push(client, false);
                            }
                        },
                        () => {},
                    );
                }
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

    /** The folder a conversation works in. */
    cwdOf(id: ConversationId): string {
        return this.#agents.get(id)?.cwd ?? this.#sessions[String(id)]?.cwd ?? this.defaultCwd;
    }

    /** Pi's skills, prompt templates, and project trust (`app/skills-context.ts`). */
    readonly #skillsContext = new SkillsContext(this, () => this.#home);

    skills(cwd: string): Skill[] {
        return this.#skillsContext.skills(cwd);
    }

    projectTrust(id: ConversationId, user: User): ProjectTrust {
        return this.#skillsContext.projectTrust(id, user);
    }

    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): ProjectTrust {
        return this.#skillsContext.setProjectTrust(id, user, choice);
    }

    skillCommands(id: ConversationId): SkillCommand[] {
        return this.#skillsContext.skillCommands(id);
    }

    promptTemplates(id: ConversationId): PromptTemplate[] {
        return this.#skillsContext.promptTemplates(id);
    }

    // ─── Extensions and owner settings (`app/owner-settings.ts`) ─────────────

    /** Whether Lancet Guard's module is on here; Pi's own setting may still turn the guard off. */
    guardOn(): boolean {
        return this.loader.enabled(GUARD_FILE);
    }

    guardStatus(): Promise<GuardStatus> {
        return guardStatus(this);
    }

    extensions(
        user: User,
    ): Promise<{ modules: ExtensionInfo[]; guard: GuardStatus; dropIns?: string }> {
        return extensions(this, user);
    }

    setExtensionEnabled(user: User, file: string, enabled: boolean): Promise<void> {
        return setExtensionEnabled(this, this.#owner, user, file, enabled);
    }

    reloadExtension(file: string): Promise<void> {
        return reloadExtension(this, this.#owner, file);
    }

    setupGuardModel(user: User): Promise<void> {
        return setupGuardModel(this, this.#owner, user);
    }

    setApprovalRule(user: User, rule: unknown): Promise<void> {
        return setApprovalRule(this, this.#owner, user, rule);
    }

    setLimitWaitHours(user: User, hours: unknown): Promise<void> {
        return setLimitWaitHours(this, this.#owner, user, hours);
    }

    extensionSettings(user: User, module: string) {
        return extensionSettings(this, user, module);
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

    /** The browser is on while its extension module is: the owner turns both off together in Extensions. */
    browserOn(): boolean {
        return this.loader.extensionNames().includes(BROWSER_EXTENSION);
    }

    #browserEvent(conversationId: ConversationId, state: BrowserState) {
        return { conversationId: Number(conversationId), ...state };
    }

    async #shutdownWorkspaceProviders(providers: ReadonlySet<WorkspaceProvider>): Promise<void> {
        if (providers.size === 0) {
            return;
        }

        await Promise.all(
            [...providers].map(async (provider) => {
                let timer: NodeJS.Timeout | undefined;
                const run = Promise.resolve()
                    .then(() => provider.shutdown?.())
                    .catch((error: unknown) => {
                        this.#log(
                            `[warning] Workspace provider shutdown failed: ${describe(error)}`,
                        );
                    });
                const timeout = new Promise<void>((resolve) => {
                    timer = setTimeout(() => {
                        this.#log(
                            `[warning] Workspace provider shutdown timed out after ${PROVIDER_SHUTDOWN_LIMIT_MS} ms`,
                        );
                        resolve();
                    }, PROVIDER_SHUTDOWN_LIMIT_MS);
                });

                await Promise.race([run, timeout]);
                clearTimeout(timer);
            }),
        );
    }

    // ─── Peers (P1 lifecycle) ───────────────────────────────────────────────

    get peersEnabled(): boolean {
        return this.config.peersEnabled && this.#peers?.enabled === true;
    }

    /** Internal B-side human peer start/message delivery adapter (lazily instantiated on first use). */
    get peerMutations(): PeerMutationDelivery {
        this.#peerMutations ??= new PeerMutationDelivery(this);

        return this.#peerMutations;
    }

    /** B-side human peer session transfer destination admission adapter (lazily instantiated). */
    get peerTransferDestination(): PeerTransferDestination {
        this.#peerTransferDestination ??= new PeerTransferDestination(this);

        return this.#peerTransferDestination;
    }

    /**
     * Run pending two-phase peer stop/start recovery when Peers is currently enabled and healthy.
     * No-op with zero admission instantiation or ledger scan while Peers is disabled.
     */
    async recoverPendingPeerMutations(
        options: { readonly waitForTask?: boolean } = {},
    ): Promise<void> {
        const service = this.peerService();

        if (service === undefined || service.storageFaulted) {
            return;
        }

        await this.peerMutations
            .recoverPendingMutations(undefined, options)
            .catch((error: unknown) =>
                this.#log(`Pending peer mutations could not be recovered: ${describe(error)}`),
            );
    }

    /**
     * Run pending two-commit peer start recovery when Peers is currently enabled and healthy.
     * No-op with zero admission instantiation or ledger scan while Peers is disabled.
     */
    async recoverPendingPeerStarts(): Promise<void> {
        const service = this.peerService();

        if (service === undefined || service.storageFaulted) {
            return;
        }

        await this.peerMutations
            .recoverPendingStarts()
            .catch((error: unknown) =>
                this.#log(`Pending peer starts could not be recovered: ${describe(error)}`),
            );
    }

    #pinPeerFolderBindingsIfPossible(): void {
        if (
            this.#rawPeerFolderBindings === undefined ||
            this.#peerFolderBindingsCache !== undefined
        ) {
            return;
        }

        try {
            this.peerFolderBindings();
        } catch {
            // Leave cache unset so subsequent folder checks fail closed without aborting startup.
        }
    }

    /** Active `PeerService` when Peers is enabled, or `undefined` when off (never touches disk when off). */
    peerService(): PeerService | undefined {
        return this.config.peersEnabled && this.#peers?.enabled === true ? this.#peers : undefined;
    }

    /** Allow-listed owner-operated outbound peer client for home server A (inert when Peers is off). */
    peerClient(): PeerClient {
        this.#peerClient ??= new PeerClient({
            getService: () => this.peerService(),
            transport:
                this.#peerTransport ??
                createNodePeerTransport({
                    allowLoopbackPeerPin: this.#peerAllowLoopbackPeerPin,
                    clock: { now: () => this.now() },
                }),
            clock: { now: () => this.now() },
            hiddenValues: this.hidden,
            actionTimeoutMs: this.#peerClientTimeouts?.actionTimeoutMs,
            probeTimeoutMs: this.#peerClientTimeouts?.probeTimeoutMs,
            listTimeoutMs: this.#peerClientTimeouts?.listTimeoutMs,
            relayLimits: this.#peerRelayLimits,
            onLinkStateChange: () => this.refreshPeerWorkerViews(),
        });

        return this.#peerClient;
    }

    /**
     * Re-schedule open rooms whose `view.peerWorkers` projection may have changed (e.g. after Peers
     * is toggled on/off, an outgoing link changes state, or an inbound status report lands).
     * When `allRooms` is false (default), only rooms currently holding peer workers are scheduled.
     */
    refreshPeerWorkerViews(allRooms = false): void {
        for (const pending of this.#rooms.values()) {
            void pending.then(
                (room) => {
                    if (allRooms || Object.keys(room.peerWorkers).length > 0) {
                        room.schedule();
                    }
                },
                () => {},
            );
        }
    }

    /** Non-secret owner-facing summary of Peers state; never writes to disk. */
    peerState(): {
        readonly enabled: boolean;
        readonly configuredEnabled: boolean;
        readonly storageFaulted: boolean;
        readonly identity: PeerPublicIdentity | null;
        readonly error: string | undefined;
    } {
        const active = this.peerService();

        return {
            enabled: active !== undefined,
            configuredEnabled: this.config.peersEnabled,
            storageFaulted: active?.storageFaulted ?? false,
            identity:
                active !== undefined && !active.storageFaulted ? active.publicIdentity() : null,
            error: this.#peersStartupError,
        };
    }

    /** Build owner-only safe local pairing defaults from a resolved endpoint candidate. */
    #buildPeerPairingDefaults(endpoint: DefaultPeerEndpoint | null): {
        readonly machineName: string;
        readonly endpoint: DefaultPeerEndpoint | null;
        readonly accessMode: string | null;
        readonly folder: DefaultPeerFolderResult;
        readonly modelPolicy: DefaultPeerModelPolicy;
    } {
        let machineName = this.#peers?.displayName ?? "Pi Pocket";

        if (this.#peers === undefined) {
            try {
                machineName = validatePeerDisplayName(
                    this.#peerDisplayName ?? hostname(),
                    "Server display name",
                );
            } catch {
                machineName = "Pi Pocket";
            }
        }

        const localDefault = this.commands.defaultModel().model;
        const localDefaultModel =
            localDefault === undefined
                ? undefined
                : `${localDefault.provider}/${localDefault.modelId}`;
        const availableModelIds = this.models
            .getAvailableSnapshot()
            .map((model) => `${model.provider}/${model.id}`);

        return {
            machineName,
            endpoint,
            accessMode: typeof this.access?.mode === "string" ? this.access.mode : null,
            folder: deriveDefaultPeerFolder({
                defaultCwd: this.defaultCwd,
                homeDir: this.#home,
                isWorkspaceUri: (path) => this.workspaceScheme(path) !== undefined,
                checkLocalDirectory: (path) => this.workspace.checkDirectory(path),
            }),
            modelPolicy: resolveDefaultPeerModelPolicy({
                subagentModels: this.config.subagentModels,
                localDefaultModel,
                availableModelIds,
            }),
        };
    }

    #toDirectDefaultEndpoint(active: ActiveDirectListenerEndpoint): DefaultPeerEndpoint {
        return Object.freeze({
            url: active.url,
            source: "direct-tailnet",
            transportMode: "tailnet-pin",
            accessMode: "tailnet-direct",
            accessLabel: "Tailscale direct (peer-pinned TLS)",
            tlsTerminatingTunnel: null,
        });
    }

    /** Currently active direct tailnet TLS 1.3 peer endpoint, or `null` when Peers is off or unbound. */
    activePeerDirectEndpoint(): ActiveDirectListenerEndpoint | null {
        const active = this.peerService();

        if (active === undefined || active.storageFaulted) {
            return null;
        }

        return this.#peerDirectListener.activeEndpoint();
    }

    /** Lazily start and return the dedicated direct tailnet TLS 1.3 peer endpoint, or `null`. */
    async ensurePeerDirectEndpoint(): Promise<ActiveDirectListenerEndpoint | null> {
        const active = this.peerService();

        if (active === undefined || active.storageFaulted) {
            return null;
        }

        const expectedId = active.publicIdentity().id;
        const started = await this.#peerDirectListener.ensureStarted(active.localIdentity());
        const current = this.peerService();

        if (
            current === undefined ||
            current.storageFaulted ||
            current.publicIdentity().id !== expectedId
        ) {
            await this.#peerDirectListener.stop();

            return null;
        }

        return started;
    }

    /** Owner-only safe local pairing defaults for this server (never sent over `/peer/v1/*`). */
    peerPairingDefaults(): {
        readonly machineName: string;
        readonly endpoint: DefaultPeerEndpoint | null;
        readonly accessMode: string | null;
        readonly folder: DefaultPeerFolderResult;
        readonly modelPolicy: DefaultPeerModelPolicy;
    } {
        const configured = resolveDefaultPeerEndpoint(this.access);

        if (configured !== null) {
            return this.#buildPeerPairingDefaults(configured);
        }

        const active = this.peerService();
        const expectedFingerprint =
            active !== undefined && !active.storageFaulted
                ? active.publicIdentity().fingerprint
                : null;
        const cached = this.#peerExternalServeDiscovery.peek(expectedFingerprint);

        if (cached !== null) {
            return this.#buildPeerPairingDefaults(cached);
        }

        const direct =
            active !== undefined && !active.storageFaulted
                ? this.#peerDirectListener.activeEndpoint()
                : null;

        return this.#buildPeerPairingDefaults(
            direct === null ? null : this.#toDirectDefaultEndpoint(direct),
        );
    }

    /** Synchronous alias for `peerPairingDefaults()`. */
    peekPeerPairingDefaults(): ReturnType<PocketApp["peerPairingDefaults"]> {
        return this.peerPairingDefaults();
    }

    /**
     * Owner-only safe local pairing defaults, with priority:
     * configured HTTPS > verified external Tailscale Serve > dedicated direct-tailnet TLS 1.3
     * listener (lazily started only when neither configured nor discovered HTTPS exists) > null.
     */
    async resolvePeerPairingDefaults(
        options: { readonly forceRefresh?: boolean; readonly signal?: AbortSignal } = {},
    ): Promise<{
        readonly machineName: string;
        readonly endpoint: DefaultPeerEndpoint | null;
        readonly accessMode: string | null;
        readonly folder: DefaultPeerFolderResult;
        readonly modelPolicy: DefaultPeerModelPolicy;
    }> {
        const configured = resolveDefaultPeerEndpoint(this.access);

        if (configured !== null) {
            return this.#buildPeerPairingDefaults(configured);
        }

        const active = this.peerService();

        if (active === undefined || active.storageFaulted) {
            return this.#buildPeerPairingDefaults(null);
        }

        if (options.signal?.aborted) {
            throw new PeerProtocolError(
                "TRANSPORT_ABORTED",
                503,
                "Pairing defaults lookup was cancelled.",
            );
        }

        const expectedIdentity = active.publicIdentity();
        const discovered = await this.#peerExternalServeDiscovery.resolve({
            expectedIdentity,
            beginSelfProbeAttempt: (attemptInput) => active.beginSelfProbeAttempt(attemptInput),
            forceRefresh: options.forceRefresh,
        });

        const configuredNow = resolveDefaultPeerEndpoint(this.access);

        if (configuredNow !== null) {
            return this.#buildPeerPairingDefaults(configuredNow);
        }

        const activeNow = this.peerService();
        const stillMatches =
            activeNow !== undefined &&
            !activeNow.storageFaulted &&
            activeNow.publicIdentity().fingerprint === expectedIdentity.fingerprint;

        if (!stillMatches) {
            return this.#buildPeerPairingDefaults(null);
        }

        if (discovered !== null) {
            return this.#buildPeerPairingDefaults(discovered);
        }

        if (options.signal?.aborted) {
            throw new PeerProtocolError(
                "TRANSPORT_ABORTED",
                503,
                "Pairing defaults lookup was cancelled.",
            );
        }

        const hadPersistedDirect = this.#peerDirectListener.hasPersistedState(expectedIdentity.id);
        let direct: ActiveDirectListenerEndpoint | null = null;

        try {
            direct = await this.ensurePeerDirectEndpoint();
        } catch (directError) {
            this.#log(`Direct peer listener failed to start: ${describe(directError)}`);
        }

        const configuredAfterDirect = resolveDefaultPeerEndpoint(this.access);

        if (configuredAfterDirect !== null) {
            if (!hadPersistedDirect) {
                await this.#peerDirectListener.stop();
            }

            return this.#buildPeerPairingDefaults(configuredAfterDirect);
        }

        const activeAfterDirect = this.peerService();
        const stillMatchesAfterDirect =
            activeAfterDirect !== undefined &&
            !activeAfterDirect.storageFaulted &&
            activeAfterDirect.publicIdentity().fingerprint === expectedIdentity.fingerprint;

        if (!stillMatchesAfterDirect) {
            await this.#peerDirectListener.stop();

            return this.#buildPeerPairingDefaults(null);
        }

        return this.#buildPeerPairingDefaults(
            direct !== null ? this.#toDirectDefaultEndpoint(direct) : null,
        );
    }

    /** Active P1 peer event feed when Peers is enabled, or `undefined` when off. */
    peerEvents(): PeerEventFeed | undefined {
        return this.peersEnabled ? this.#peerEvents : undefined;
    }

    /** Active B-side human approval relay bridge when Peers is enabled, or `undefined` when off. */
    peerApprovals(): PeerApprovalsBridge | undefined {
        return this.peersEnabled ? this.#peerApprovals : undefined;
    }

    /** Active durable B-side peer run-outcomes journal when Peers is enabled, or `undefined` when off. */
    peerRunOutcomes(): PeerRunOutcomesJournal | undefined {
        return this.peersEnabled ? this.#peerRunOutcomes : undefined;
    }

    /** Active A-side persisted report inbox when Peers is enabled, or `undefined` when off. */
    peerReportsInbox(): PeerReportsInbox | undefined {
        return this.peersEnabled ? this.#peerReportsInbox : undefined;
    }

    /** Active B-side opt-in report sender when Peers is enabled, or `undefined` when off. */
    peerReportSender(): PeerReportSender | undefined {
        return this.peersEnabled ? this.#peerReportSender : undefined;
    }

    /** Immutable `peerOrigin` stamp for a session, its subagents, or any fork/linked ancestor. */
    peerOriginOf(id: ConversationId): PeerOrigin | undefined {
        const root = this.rootOf(id);
        const direct =
            this.#sessions[String(root)]?.peerOrigin ?? this.#sessions[String(id)]?.peerOrigin;

        if (direct !== undefined) {
            return direct;
        }

        const visited = new Set<number>([Number(root), Number(id)]);
        const queue: number[] = [];
        const startMeta = this.#sessions[String(root)] ?? this.#sessions[String(id)];

        if (startMeta?.linkedFrom !== undefined) {
            queue.push(startMeta.linkedFrom.id);
        }

        if (startMeta?.forkedFrom !== undefined) {
            queue.push(startMeta.forkedFrom.id);
        }

        let hops = 0;

        while (queue.length > 0 && hops < 64) {
            const nextId = queue.shift()!;

            hops += 1;

            if (visited.has(nextId)) {
                continue;
            }

            visited.add(nextId);

            const ancestor = this.#sessions[String(nextId)];

            if (ancestor === undefined) {
                continue;
            }

            if (ancestor.peerOrigin !== undefined) {
                return ancestor.peerOrigin;
            }

            if (ancestor.linkedFrom !== undefined) {
                queue.push(ancestor.linkedFrom.id);
            }

            if (ancestor.forkedFrom !== undefined) {
                queue.push(ancestor.forkedFrom.id);
            }
        }

        return undefined;
    }

    /** True iff `id` (or its root session) originated from a peer link. */
    isPeerOriginConversation(id: ConversationId): boolean {
        return this.peerOriginOf(id) !== undefined;
    }

    /** Refuse workspace provider addresses on any `peerOrigin` session or descendant (rule 39). */
    assertPeerOriginNoWorkspace(id: ConversationId, cwd: string): void {
        try {
            assertPeerOriginNoWorkspace(
                this.peerOriginOf(id),
                this.workspaceScheme(cwd.trim()) !== undefined,
            );
        } catch (error) {
            if (error instanceof PeerProtocolError) {
                throw new HttpError(403, error.message);
            }

            throw error;
        }
    }

    /**
     * Refuse model selection outside the originating link's stored allowed model scope; fails closed
     * when the originating link is missing, expired, or Peers is off. Never falls back to current
     * server-wide `subagentModels`.
     */
    assertPeerOriginModelAllowed(origin: PeerOrigin, modelSpec: string): void {
        const link = this.peerService()?.getIncomingLink(origin.linkId);

        if (link === undefined) {
            throw new HttpError(
                403,
                "Cannot select a model on a peer-origin session while its peer link is inactive.",
            );
        }

        const availableIds = this.models
            .getAvailableSnapshot()
            .map((model) => `${model.provider}/${model.id}`);

        try {
            assertPeerModelAllowed(link.ceiling, modelSpec, availableIds);
        } catch (error) {
            if (error instanceof PeerProtocolError) {
                throw new HttpError(403, error.message);
            }

            throw error;
        }
    }

    /**
     * Refuse model changes outside the link's allowed model scope on any `peerOrigin` session or
     * descendant; no-op with zero peer lookups for ordinary sessions without a `peerOrigin` stamp.
     */
    assertPeerOriginModelChangeAllowed(id: ConversationId, modelSpec: string): void {
        const origin = this.peerOriginOf(id);

        if (origin === undefined) {
            return;
        }

        this.assertPeerOriginModelAllowed(origin, modelSpec);
    }

    /** True iff `cwd` is a non-empty string naming a workspace provider URI. */
    #isWorkspaceCwd(cwd: string | undefined): boolean {
        return typeof cwd === "string" && this.workspaceScheme(cwd.trim()) !== undefined;
    }

    /**
     * True iff either the stored session metadata `cwd` or the actual `AgentDoc` `cwd` (or fallback
     * `cwdOf` when neither is present) names a workspace URI. Discrepancies always fail closed.
     */
    #isWorkspaceSession(id: ConversationId, meta: SessionMeta | undefined): boolean {
        const metaCwd = typeof meta?.cwd === "string" ? meta.cwd.trim() : "";
        const agentCwd = this.#agents.get(id)?.cwd?.trim() ?? "";

        if (this.#isWorkspaceCwd(metaCwd) || this.#isWorkspaceCwd(agentCwd)) {
            return true;
        }

        return metaCwd === "" && agentCwd === "" ? this.#isWorkspaceCwd(this.cwdOf(id)) : false;
    }

    /**
     * Register the narrow internal Gondolin peer-sandbox provisioner (B-selected sandbox-only
     * peer links). Never widens `requireWorkspaceOwner` or exposes owner sandboxes to peers.
     */
    registerPeerSandboxProvisioner(provisioner: PeerSandboxProvisioner): () => void {
        const token = Symbol("peer-sandbox-provisioner");

        this.#peerSandboxProvisioner = { token, provisioner };
        this.#peerSandboxAvailable = false;
        this.#peerSandboxCheckSeq += 1;

        return () => {
            if (this.#peerSandboxProvisioner?.token === token) {
                this.#peerSandboxProvisioner = undefined;
                this.#peerSandboxAvailable = false;
                this.#peerSandboxCheckSeq += 1;
            }
        };
    }

    /** Current registered B-side internal peer-sandbox provisioner, if Gondolin is active. */
    peerSandboxProvisioner(): PeerSandboxProvisioner | undefined {
        if (
            this.#peerSandboxProvisioner === undefined ||
            !this.#workspaceProviders.has("gondolin")
        ) {
            return undefined;
        }

        return this.#peerSandboxProvisioner.provisioner;
    }

    /** True iff Gondolin peer sandboxes are registered and passed the latest availability check. */
    peerSandboxAvailable(): boolean {
        return (
            this.#peerSandboxProvisioner !== undefined &&
            this.#workspaceProviders.has("gondolin") &&
            this.#peerSandboxAvailable
        );
    }

    /**
     * Probe live Gondolin peer-sandbox availability fail-closed and cache the result for
     * `peerAdvertisedCapabilities()`. Stale probes from replaced/unregistered providers are ignored.
     */
    async refreshPeerSandboxAvailability(): Promise<PeerSandboxAvailability> {
        const entry = this.#peerSandboxProvisioner;

        if (entry === undefined || !this.#workspaceProviders.has("gondolin")) {
            this.#peerSandboxAvailable = false;

            return {
                available: false,
                reason: "Gondolin sandboxes are not enabled on this server.",
            };
        }

        const seq = ++this.#peerSandboxCheckSeq;

        let result: PeerSandboxAvailability;

        try {
            result = await entry.provisioner.checkAvailability();
        } catch {
            result = {
                available: false,
                reason: "Gondolin sandbox availability check failed.",
            };
        }

        if (
            this.#peerSandboxProvisioner?.token === entry.token &&
            this.#peerSandboxCheckSeq === seq &&
            this.#workspaceProviders.has("gondolin")
        ) {
            this.#peerSandboxAvailable = result.available;
        } else if (this.#peerSandboxProvisioner?.token !== entry.token) {
            return {
                available: false,
                reason: "Gondolin sandbox provider changed during availability check.",
            };
        }

        return result;
    }

    /**
     * Verify whether a session's workspace URI is an exact B-server-issued own-link Gondolin
     * sandbox binding backed by the live registered provisioner. Returns the owning `linkId` ONLY
     * when every invariant holds; otherwise returns `undefined` (fail closed).
     */
    verifyPeerSandboxSessionBinding(
        sessionId: number,
        meta: Pick<SessionMeta, "peerOrigin" | "peerSandbox" | "cwd"> | undefined,
        options: {
            readonly metaCwd?: string;
            readonly agentCwd?: string;
            readonly allowProvisioning?: boolean;
        } = {},
    ): string | undefined {
        if (meta?.peerOrigin === undefined || meta.peerSandbox === undefined) {
            return undefined;
        }

        const provisioner = this.peerSandboxProvisioner();

        if (provisioner === undefined) {
            return undefined;
        }

        const metaCwd = (options.metaCwd ?? meta.cwd ?? "").trim();
        const cid = sessionId as unknown as ConversationId;
        const agentCwd = (options.agentCwd ?? this.#agents.get(cid)?.cwd ?? "").trim();

        if (!isPeerOwnedSandboxCwd(metaCwd, meta.peerOrigin, meta.peerSandbox)) {
            return undefined;
        }

        if (agentCwd !== "" && agentCwd !== metaCwd) {
            return undefined;
        }

        const verified = provisioner.verifyBinding({
            sandboxId: meta.peerSandbox.sandboxId,
            cwd: metaCwd,
            linkId: meta.peerOrigin.linkId,
            operationKey: meta.peerSandbox.operationKey,
            ...(options.allowProvisioning === true ? {} : { sessionId }),
        });

        if (verified === null) {
            return undefined;
        }

        if (options.allowProvisioning !== true && verified.state !== "bound") {
            return undefined;
        }

        return verified.linkId;
    }

    /**
     * Reconcile orphan peer-managed Gondolin sandboxes on startup/recovery, preserving only
     * sandboxes attached to live non-deleted sessions whose incoming link is still active.
     */
    async reconcileOrphanPeerSandboxes(): Promise<{
        readonly cleaned: number;
        readonly retained: number;
        readonly failed: number;
    }> {
        const provisioner = this.peerSandboxProvisioner();

        if (provisioner === undefined) {
            return { cleaned: 0, retained: 0, failed: 0 };
        }

        const service = this.peerService();
        const sessionsSnap = await this.harness.snapshot(SessionsDoc, context);
        const deletedSnap = await this.harness.snapshot(DeletedDoc, context);
        const sessions = sessionsSnap?.items ?? {};
        const deleted = deletedSnap?.items ?? {};

        // First bind any crashed-after-Commit-1 session whose metadata already carries peerSandbox.
        for (const [sidStr, meta] of Object.entries(sessions)) {
            if (Object.hasOwn(deleted, sidStr)) {
                continue;
            }

            if (meta.peerOrigin === undefined || meta.peerSandbox === undefined) {
                continue;
            }

            if (service?.getIncomingLink(meta.peerOrigin.linkId) === undefined) {
                continue;
            }

            const sessionId = Number(sidStr);

            if (!Number.isSafeInteger(sessionId) || sessionId < 1) {
                continue;
            }

            const existing = provisioner.verifyBinding({
                sandboxId: meta.peerSandbox.sandboxId,
                cwd: meta.cwd,
                linkId: meta.peerOrigin.linkId,
                operationKey: meta.peerSandbox.operationKey,
            });

            if (existing !== null && existing.state === "provisioning") {
                try {
                    provisioner.bindSession({
                        sandboxId: meta.peerSandbox.sandboxId,
                        linkId: meta.peerOrigin.linkId,
                        operationKey: meta.peerSandbox.operationKey,
                        sessionId,
                    });
                } catch {
                    // Fail closed: leave for orphan cleanup if mismatched.
                }
            }
        }

        return provisioner.reconcileOrphans((binding) => {
            if (binding.state !== "bound" || binding.sessionId === undefined) {
                return false;
            }

            const sidKey = String(binding.sessionId);

            if (Object.hasOwn(deleted, sidKey) || !Object.hasOwn(sessions, sidKey)) {
                return false;
            }

            const meta = sessions[sidKey]!;

            if (service?.getIncomingLink(binding.linkId) === undefined) {
                return false;
            }

            return (
                meta.peerOrigin?.linkId === binding.linkId &&
                meta.peerSandbox?.sandboxId === binding.sandboxId &&
                meta.peerSandbox?.operationKey === binding.operationKey &&
                meta.cwd === binding.cwd
            );
        });
    }

    /**
     * Build B's last authoritative pre-removal fence classification from pre-removal `SessionMeta`
     * and live `AgentDoc` cwd (never a stale event cache). Returns `undefined` if no authoritative
     * classification remains so removal notices fail closed.
     */
    #peerRemovedSessionSubject(
        id: ConversationId,
        preRemovalMeta: SessionMeta | undefined,
    ): PeerSessionSubject | undefined {
        if (preRemovalMeta === undefined) {
            return undefined;
        }

        const metaCwd = typeof preRemovalMeta.cwd === "string" ? preRemovalMeta.cwd.trim() : "";
        const agentCwd = this.#agents.get(id)?.cwd?.trim() ?? "";

        if (metaCwd === "" && agentCwd === "") {
            return undefined;
        }

        const peerSandboxLinkId = this.verifyPeerSandboxSessionBinding(Number(id), preRemovalMeta, {
            metaCwd,
            agentCwd,
        });

        return Object.freeze({
            sessionId: Number(id),
            exists: true,
            removed: false,
            isSubagentOrInternal: this.#parents.has(id),
            isPip: preRemovalMeta.pip !== undefined,
            isWorkspace: this.#isWorkspaceCwd(metaCwd) || this.#isWorkspaceCwd(agentCwd),
            peerOrigin: preRemovalMeta.peerOrigin,
            ...(peerSandboxLinkId === undefined ? {} : { peerSandboxLinkId }),
        });
    }

    /** Build the fence subject describing one conversation on B for `evaluatePeerSessionAccess`. */
    peerSessionSubject(id: ConversationId): PeerSessionSubject {
        const key = String(id);
        const root = this.rootOf(id);
        const meta = this.#sessions[key];
        const removed = this.#removed.has(key) || this.#removed.has(String(root));
        const isSubagentOrInternal =
            this.#parents.has(id) || (meta === undefined && this.#agents.has(id));
        const peerSandboxLinkId =
            !removed && !isSubagentOrInternal && meta?.pip === undefined
                ? this.verifyPeerSandboxSessionBinding(Number(id), meta)
                : undefined;

        return Object.freeze({
            sessionId: Number(id),
            exists: meta !== undefined || removed || isSubagentOrInternal,
            removed,
            isSubagentOrInternal,
            isPip: meta?.pip !== undefined,
            isWorkspace: this.#isWorkspaceSession(id, meta),
            peerOrigin: meta?.peerOrigin,
            ...(peerSandboxLinkId === undefined ? {} : { peerSandboxLinkId }),
        });
    }

    /** Verify B's managed `worktrees/` destination confinement and private permissions (`0700`). */
    peerWorktreeDestinationSafety(): WorktreeDestinationSafety {
        return checkWorktreeDestinationSafety(this.managedStorage);
    }

    /**
     * Advertised capabilities for `GET /peer/v1/descriptor`.
     * Keeps `peer.worktree.v1` OFF whenever B's managed worktree destination safety cannot be guaranteed,
     * and dynamically adds `peer.sandbox.only.v1` ONLY when Gondolin peer sandboxes are active and verified.
     */
    peerAdvertisedCapabilities(): readonly string[] {
        const worktreeSafe = this.peerWorktreeDestinationSafety().safe;
        const sandboxAvailable = this.peerSandboxAvailable();

        if (worktreeSafe && !sandboxAvailable) {
            return DEFAULT_LOCAL_PEER_CAPABILITIES;
        }

        const caps = worktreeSafe
            ? [...DEFAULT_LOCAL_PEER_CAPABILITIES]
            : DEFAULT_LOCAL_PEER_CAPABILITIES.filter((cap) => cap !== PEER_CAPABILITY_WORKTREE_V1);

        if (sandboxAvailable) {
            caps.push(PEER_CAPABILITY_SANDBOX_ONLY_V1);
            caps.sort();
        }

        return Object.freeze(caps);
    }

    /** Verify that a B-managed peer worktree folder stays pinned inside `ManagedStorage`'s `worktrees/` root. */
    verifyPeerWorktreeFolder(worktree: Pick<Worktree, "path">): string {
        const safety = this.peerWorktreeDestinationSafety();

        if (!safety.safe) {
            throw new PeerProtocolError(
                "STORAGE_DAMAGED",
                503,
                "Worktree destination safety cannot be guaranteed on this server.",
            );
        }

        const name = basename(worktree.path);

        if (
            !name ||
            name === "." ||
            name === ".." ||
            (worktree.path !== join(this.dataDir, "worktrees", name) &&
                worktree.path !== join(safety.root, name))
        ) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                403,
                "Worktree path is outside the managed worktrees directory.",
            );
        }

        let verified: string | undefined;

        try {
            verified = this.managedStorage.folder("worktrees", name);
        } catch {
            throw new PeerProtocolError(
                "STORAGE_DAMAGED",
                503,
                "Managed worktree directory identity could not be verified.",
            );
        }

        if (verified === undefined) {
            throw new PeerProtocolError(
                "FOLDER_FORBIDDEN",
                403,
                "Managed worktree directory is missing.",
            );
        }

        return verified;
    }

    /** Explicit owner-configured startup local folder bindings for peer `start` scope (default-deny: empty). */
    peerFolderBindings(): ReadonlyMap<string, string> {
        this.#peerFolderBindingsCache ??= validatePeerFolderBindings(this.#rawPeerFolderBindings, {
            isWorkspaceUri: (path) => this.workspaceScheme(path) !== undefined,
            checkLocalDirectory: (path) => this.workspace.checkDirectory(path),
        });

        return this.#peerFolderBindingsCache;
    }

    /**
     * Resolve effective local folder bindings for one incoming peer principal:
     * - If the link carries persisted B-pinned `folderBindings`, use ONLY those (intersected with
     *   its ceiling labels) so later server-wide config edits can NEVER silently remap or widen it.
     * - Older links without per-link `folderBindings` safely fall back ONLY to explicit startup
     *   `OpenOptions.peerFolderBindings` (never to dynamically added `config.peerFolderBindings`).
     */
    peerFolderBindingsFor(
        principal: Pick<PeerPrincipal, "ceiling" | "folderBindings">,
    ): ReadonlyMap<string, string> {
        if (principal.ceiling.sandboxOnly === true) {
            return new Map();
        }

        if (principal.folderBindings !== undefined) {
            const allowed = new Set(principal.ceiling.folders);
            const map = new Map<string, string>();

            for (const [label, canonicalPath] of Object.entries(principal.folderBindings)) {
                if (allowed.has(label)) {
                    map.set(label, canonicalPath);
                }
            }

            return map;
        }

        return this.peerFolderBindings();
    }

    /** Persisted opt-in B-owner canonical folder bindings configured for future peer grants. */
    configuredPeerFolderBindings(): ReadonlyMap<string, string> | undefined {
        const raw = this.config.peerFolderBindings;

        if (raw === undefined) {
            return undefined;
        }

        const out = new Map<string, string>();

        for (const [label, canonicalPath] of Object.entries(raw)) {
            out.set(label, canonicalPath);
        }

        return out;
    }

    /**
     * Persist opt-in B-owner canonical local folder bindings (`label -> realpath`) for future peer
     * offers and confirmations. Never remaps or widens already-confirmed incoming links.
     */
    setPeerFolderBindings(
        bindings: Readonly<Record<string, string>>,
    ): Readonly<Record<string, string>> {
        const validated = validatePeerFolderBindings(bindings, {
            isWorkspaceUri: (path) => this.workspaceScheme(path) !== undefined,
            checkLocalDirectory: (path) => this.workspace.checkDirectory(path),
        });
        const sorted: Record<string, string> = {};

        for (const label of [...validated.keys()].sort()) {
            sorted[label] = validated.get(label)!;
        }

        this.config.peerFolderBindings = Object.keys(sorted).length === 0 ? undefined : sorted;

        return Object.freeze(sorted);
    }

    /** Explicitly enable Peers (owner-only): verifies/initializes storage BEFORE persisting enabled. */
    enablePeers(): PeerPublicIdentity {
        const service = this.#ensurePeerService();
        const identity = service.enable();

        try {
            this.config.peersEnabled = true;
        } catch (error) {
            service.dispose();

            throw error;
        }

        this.#peerEvents?.dispose();
        this.#peerEvents = new PeerEventFeed(this);
        this.#peerApprovals?.dispose();
        this.#peerApprovals = new PeerApprovalsBridge(this);
        this.#peerRunOutcomes?.dispose();
        this.#peerRunOutcomes = new PeerRunOutcomesJournal(this, this.#peerRunOutcomesOptions);
        this.#startPeerReports(service);

        if (this.harness !== undefined) {
            void this.#peerRunOutcomes.loadAndRecover().catch(() => {});
        }

        this.#peersStartupError = undefined;
        this.#peerExternalServeDiscovery.invalidate();
        this.#pinPeerFolderBindingsIfPossible();

        if (this.#peerDirectListener.hasPersistedState(identity.id)) {
            void this.ensurePeerDirectEndpoint().catch((error) => {
                if (!this.isClosingError(error)) {
                    this.#log(`Direct peer listener failed to restart: ${describe(error)}`);
                }
            });
        }

        void this.#refreshClients((user) => user.role === "owner");
        this.refreshPeerWorkerViews(true);

        return identity;
    }

    /**
     * Live B-side owner narrowing for an incoming link: persists the narrowed ceiling, aborts open
     * requests/polls for the link, prunes ONLY newly-invalid queued items in `PeerQueueDoc` (keeping
     * still-valid items of this link, other links, and local work intact), and promptly retires or
     * repairs eligible pending mutations for the link.
     */
    async narrowIncomingPeerLink(
        linkId: string,
        nextCeiling: unknown,
    ): Promise<StoredIncomingLink> {
        const { link } = await this.narrowIncomingPeerLinkDetailed(linkId, nextCeiling);

        return link;
    }

    /**
     * Same as `narrowIncomingPeerLink`, also reporting whether async post-narrow cleanup succeeded
     * (persisted narrowing is never undone if async cleanup partially fails).
     */
    async narrowIncomingPeerLinkDetailed(
        linkId: string,
        nextCeiling: unknown,
        options: { readonly signal?: AbortSignal } = {},
    ): Promise<{
        readonly link: StoredIncomingLink;
        readonly cleanupComplete: boolean;
        readonly cleanupFailures: readonly ("queue_prune" | "pending_recovery")[];
    }> {
        if (options.signal?.aborted) {
            throw new PeerProtocolError(
                "TRANSPORT_ABORTED",
                503,
                "Peer link narrowing was cancelled.",
            );
        }

        const service = this.peerService();

        if (service === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        const existingLink = service.listIncomingLinks().find((link) => link.linkId === linkId);
        const requestsSandboxOnly =
            nextCeiling !== null &&
            typeof nextCeiling === "object" &&
            !Array.isArray(nextCeiling) &&
            (nextCeiling as { sandboxOnly?: unknown }).sandboxOnly === true;

        if (
            existingLink !== undefined &&
            existingLink.ceiling.sandboxOnly !== true &&
            requestsSandboxOnly
        ) {
            const availability = await this.refreshPeerSandboxAvailability();

            if (options.signal?.aborted) {
                throw new PeerProtocolError(
                    "TRANSPORT_ABORTED",
                    503,
                    "Peer link narrowing was cancelled.",
                );
            }

            if (!availability.available) {
                throw new PeerProtocolError(
                    "SANDBOX_UNAVAILABLE",
                    503,
                    availability.reason ?? "Gondolin sandboxes are unavailable on this server.",
                );
            }
        }

        if (options.signal?.aborted) {
            throw new PeerProtocolError(
                "TRANSPORT_ABORTED",
                503,
                "Peer link narrowing was cancelled.",
            );
        }

        let updated: StoredIncomingLink;

        this.#explicitPeerLifecycleLinks.add(linkId);

        try {
            updated = service.narrowIncomingLink(linkId, nextCeiling);
        } finally {
            this.#explicitPeerLifecycleLinks.delete(linkId);
        }

        this.#peerEvents?.abortLinkPollers(updated.linkId);
        this.#peerApprovals?.invalidateLink(updated.linkId);
        this.#peerRunOutcomes?.abortLinkPollers(updated.linkId);

        const cleanupFailures: ("queue_prune" | "pending_recovery")[] = [];

        if (this.#closing !== undefined || this.#closingStarted || this.harness === undefined) {
            cleanupFailures.push("queue_prune", "pending_recovery");
        } else {
            await this.#trackPeerLifecycleOp(async () => {
                try {
                    await pruneInvalidPeerQueues(this, { linkId: updated.linkId });
                } catch (error) {
                    cleanupFailures.push("queue_prune");

                    if (!this.isClosingError(error)) {
                        this.#log(
                            `Peer queue prune failed after narrowing ${updated.linkId}: ${describe(error)}`,
                        );
                    }
                }

                const recovered = await this.#recoverPendingPeerMutationsIfAny(updated.linkId, {
                    waitForTask: false,
                });

                if (!recovered) {
                    cleanupFailures.push("pending_recovery");
                }
            });
        }

        return {
            link: updated,
            cleanupComplete: cleanupFailures.length === 0,
            cleanupFailures,
        };
    }

    /**
     * Receiver-owner-only update for an incoming link's numeric limits (`maxSpendUsd`,
     * `maxRunningSessions`, `maxStartsPerHour`, `maxMessagesPerHour`). Never widens scopes, reach,
     * folders, models, or opt-in modes. Runs post-tightening queue/mutation cleanup when any limit
     * was lowered or added.
     */
    async updateIncomingPeerLinkLimits(
        linkId: string,
        limits: unknown,
        options: { readonly signal?: AbortSignal } = {},
    ): Promise<{
        readonly link: StoredIncomingLink;
        readonly cleanupComplete: boolean;
        readonly cleanupFailures: readonly ("queue_prune" | "pending_recovery")[];
    }> {
        if (options.signal?.aborted) {
            throw new PeerProtocolError(
                "TRANSPORT_ABORTED",
                503,
                "Peer link limit update was cancelled.",
            );
        }

        const service = this.peerService();

        if (service === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        const existingLink = service.listIncomingLinks().find((link) => link.linkId === linkId);
        let updated: StoredIncomingLink;

        this.#explicitPeerLifecycleLinks.add(linkId);

        try {
            updated = service.updateIncomingLinkLimits(linkId, limits);
        } finally {
            this.#explicitPeerLifecycleLinks.delete(linkId);
        }

        const tightened =
            existingLink !== undefined &&
            arePeerLimitsTightened(existingLink.ceiling, updated.ceiling);

        if (!tightened) {
            return {
                link: updated,
                cleanupComplete: true,
                cleanupFailures: [],
            };
        }

        this.#peerEvents?.abortLinkPollers(updated.linkId);
        this.#peerApprovals?.invalidateLink(updated.linkId);
        this.#peerRunOutcomes?.abortLinkPollers(updated.linkId);

        const cleanupFailures: ("queue_prune" | "pending_recovery")[] = [];

        if (this.#closing !== undefined || this.#closingStarted || this.harness === undefined) {
            cleanupFailures.push("queue_prune", "pending_recovery");
        } else {
            await this.#trackPeerLifecycleOp(async () => {
                try {
                    await pruneInvalidPeerQueues(this, { linkId: updated.linkId });
                } catch (error) {
                    cleanupFailures.push("queue_prune");

                    if (!this.isClosingError(error)) {
                        this.#log(
                            `Peer queue prune failed after updating limits for ${updated.linkId}: ${describe(error)}`,
                        );
                    }
                }

                const recovered = await this.#recoverPendingPeerMutationsIfAny(updated.linkId, {
                    waitForTask: false,
                });

                if (!recovered) {
                    cleanupFailures.push("pending_recovery");
                }
            });
        }

        return {
            link: updated,
            cleanupComplete: cleanupFailures.length === 0,
            cleanupFailures,
        };
    }

    /**
     * Live B-side incoming-link revocation (rule 50): immediately revokes the key, aborts open
     * requests/polls for the link, prunes ONLY this link's queued items from `PeerQueueDoc`,
     * promptly retires/repairs pending mutations for the link, and optionally stops currently active
     * captured runs of THIS link's `peerOrigin` sessions (`stopPeerOriginRuns`, default `true`)
     * without ever aborting unrelated ordinary/local runs, other-link runs, or replacement tasks.
     *
     * Immediate durable authorization revocation is never undone if async cleanup partially fails;
     * `cleanupComplete`, `cleanupFailures`, and `failedRunStops` explicitly report partial cleanup.
     */
    async revokeIncomingPeerLink(
        linkId: string,
        options: { readonly stopPeerOriginRuns?: boolean } = {},
    ): Promise<{
        readonly revoked: boolean;
        readonly stopPeerOriginRuns: boolean;
        readonly stoppedRuns: number;
        readonly cleanupComplete: boolean;
        readonly cleanupFailures: readonly ("queue_prune" | "pending_recovery" | "stop_runs")[];
        readonly failedRunStops: number;
    }> {
        const service = this.peerService();

        if (service === undefined) {
            throw new PeerProtocolError("PEERS_DISABLED", 404, "Peers are disabled.");
        }

        const stopPeerOriginRuns = options.stopPeerOriginRuns ?? true;
        let revoked: boolean;

        this.#explicitPeerLifecycleLinks.add(linkId);

        try {
            revoked = service.revokeIncomingLink(linkId);
        } finally {
            this.#explicitPeerLifecycleLinks.delete(linkId);
        }

        if (!revoked) {
            return {
                revoked: false,
                stopPeerOriginRuns,
                stoppedRuns: 0,
                cleanupComplete: true,
                cleanupFailures: [],
                failedRunStops: 0,
            };
        }

        // Capture ONLY currently busy runs of THIS link's `peerOrigin` sessions synchronously right
        // after revocation so no unrelated ordinary/local, other-link, or replacement task is targeted.
        const expectedPrincipal = peerPrincipalId(linkId);
        const peerOriginTargets: { readonly id: ConversationId; readonly taskId: TaskId }[] = [];

        if (stopPeerOriginRuns) {
            for (const [id, taskId] of this.#busy) {
                const origin = this.peerOriginOf(id);

                if (origin?.linkId === linkId && origin.principalId === expectedPrincipal) {
                    peerOriginTargets.push({ id, taskId });
                }
            }
        }

        this.#peerEvents?.abortLinkPollers(linkId);
        this.#peerApprovals?.invalidateLink(linkId);
        this.#peerRunOutcomes?.abortLinkPollers(linkId);

        let stoppedRuns = 0;
        let failedRunStops = 0;
        const cleanupFailures: ("queue_prune" | "pending_recovery" | "stop_runs")[] = [];

        if (this.#closing !== undefined || this.#closingStarted || this.harness === undefined) {
            cleanupFailures.push("queue_prune", "pending_recovery");

            if (peerOriginTargets.length > 0) {
                failedRunStops = peerOriginTargets.length;
                cleanupFailures.push("stop_runs");
            }
        } else {
            await this.#trackPeerLifecycleOp(async () => {
                try {
                    await pruneInvalidPeerQueues(this, { linkId });
                } catch (error) {
                    cleanupFailures.push("queue_prune");

                    if (!this.isClosingError(error)) {
                        this.#log(
                            `Peer queue prune failed after revoking ${linkId}: ${describe(error)}`,
                        );
                    }
                }

                const recovered = await this.#recoverPendingPeerMutationsIfAny(linkId, {
                    waitForTask: false,
                });

                await this.#peerRunOutcomes?.retireLink(linkId);

                if (!recovered) {
                    cleanupFailures.push("pending_recovery");
                }

                for (const target of peerOriginTargets) {
                    await this.noteStop(
                        target.id,
                        {
                            by: "access",
                            note: "Stopped because the originating peer link was revoked.",
                        },
                        target.taskId,
                    ).catch(() => {});

                    try {
                        await this.harness.abortTask(target.taskId, context);

                        const after = await this.harness.getTask(target.taskId, context);

                        if (
                            after?.abortRequested === true ||
                            (after?.state.status === "terminal" &&
                                after.state.outcome.status === "aborted")
                        ) {
                            stoppedRuns += 1;
                        }
                    } catch (error) {
                        failedRunStops += 1;

                        if (!this.isClosingError(error)) {
                            this.#log(
                                `could not stop peer-origin task ${String(target.taskId)} in ${String(target.id)}: ${describe(error)}`,
                            );
                        }
                    } finally {
                        void this.promoteSurvivingInbox(target.id, target.taskId);
                    }
                }

                if (failedRunStops > 0) {
                    cleanupFailures.push("stop_runs");
                }

                const sandboxProvisioner = this.peerSandboxProvisioner();

                if (sandboxProvisioner !== undefined) {
                    await sandboxProvisioner.cleanupLink(linkId, "link_revoked").catch((error) => {
                        if (!this.isClosingError(error)) {
                            this.#log(
                                `Peer sandbox cleanup failed after revoking ${linkId}: ${describe(error)}`,
                            );
                        }
                    });
                }
            });
        }

        return {
            revoked: true,
            stopPeerOriginRuns,
            stoppedRuns,
            cleanupComplete: cleanupFailures.length === 0,
            cleanupFailures,
            failedRunStops,
        };
    }

    /**
     * Expire overdue idle links immediately and enforce B-side cleanup (abort open polls, prune
     * invalid queued items, and retire/repair eligible pending mutations) for every expired incoming link.
     */
    async pruneExpiredPeerLinks(): Promise<{
        readonly incoming: readonly StoredIncomingLink[];
        readonly outgoing: readonly StoredOutgoingLink[];
    }> {
        const service = this.peerService();

        if (service === undefined || service.storageFaulted) {
            return { incoming: [], outgoing: [] };
        }

        let expired: {
            readonly incoming: readonly StoredIncomingLink[];
            readonly outgoing: readonly StoredOutgoingLink[];
        };

        this.#inExplicitPeerExpiry = true;

        try {
            expired = service.pruneExpiredLinks();
        } finally {
            this.#inExplicitPeerExpiry = false;
        }

        if (expired.incoming.length > 0) {
            for (const link of expired.incoming) {
                this.#peerEvents?.abortLinkPollers(link.linkId);
                this.#peerApprovals?.invalidateLink(link.linkId);
                this.#peerRunOutcomes?.abortLinkPollers(link.linkId);
            }

            await this.#trackPeerLifecycleOp(async () => {
                for (const link of expired.incoming) {
                    await pruneInvalidPeerQueues(this, { linkId: link.linkId });
                    await this.#recoverPendingPeerMutationsIfAny(link.linkId, {
                        waitForTask: false,
                    });
                    await this.#peerRunOutcomes?.retireLink(link.linkId);
                    await this.peerSandboxProvisioner()
                        ?.cleanupLink(link.linkId, "link_expired")
                        .catch(() => {});
                }
            });
        }

        return expired;
    }

    /** Immediately disable Peers (owner-only): persists off, aborts live link work, wipes volatile state. */
    disablePeers(): void {
        try {
            this.config.peersEnabled = false;
        } finally {
            this.#peersStartupError = undefined;
            this.#peerEvents?.dispose();
            this.#peerEvents = undefined;
            this.#peerApprovals?.dispose();
            this.#peerApprovals = undefined;
            this.#peerRunOutcomes?.dispose();
            this.#peerRunOutcomes = undefined;
            this.#disposePeerReports();
            this.#peerClient?.clearCaches();
            this.#peerExternalServeDiscovery.invalidate();
            this.#stopPeerDirectListener();
            this.peerAgentRead.clear();
            this.#peers?.disable();
            void this.#refreshClients((user) => user.role === "owner");
            this.refreshPeerWorkerViews(true);
        }
    }

    /** Read recent peer audit entries without creating any files when Peers is off. */
    readPeerAudit(limit?: number): readonly PeerAuditRecord[] {
        if (this.#peers !== undefined) {
            return this.#peers.readAudit(limit);
        }

        return new PeerAuditLog({
            dataDir: this.dataDir,
            clock: { now: () => this.now() },
            hiddenValues: this.hidden,
        }).readRecent(limit);
    }

    #trackPeerLifecycleOp(run: () => Promise<void>): Promise<void> {
        if (this.#closing !== undefined || this.#closingStarted || this.harness === undefined) {
            return Promise.resolve();
        }

        const op = (async () => {
            try {
                await run();
            } catch (error) {
                if (!this.isClosingError(error)) {
                    this.#log(`Peer lifecycle enforcement failed: ${describe(error)}`);
                }
            }
        })();

        this.#peerLifecycleOps.add(op);
        void op.finally(() => {
            this.#peerLifecycleOps.delete(op);
        });

        return op;
    }

    async #recoverPendingPeerMutationsIfAny(
        linkId?: string,
        options: {
            readonly waitForTask?: boolean;
            readonly repairOrExpireOnly?: boolean;
        } = {},
    ): Promise<boolean> {
        if (this.#closing !== undefined || this.#closingStarted || this.harness === undefined) {
            return false;
        }

        try {
            const snapshot = await this.harness.snapshot(PeerAdmissionDoc, context);

            if (snapshot === undefined) {
                return true;
            }

            let hasPending =
                snapshot.stagedWorktrees !== undefined &&
                Object.values(snapshot.stagedWorktrees).some(
                    (entry) => linkId === undefined || entry.linkId === linkId,
                );

            for (const [entryLinkId, state] of Object.entries(snapshot.links)) {
                if (hasPending) {
                    break;
                }

                if (linkId !== undefined && entryLinkId !== linkId) {
                    continue;
                }

                if (
                    Object.values(state.receipts).some((receipt) => receipt.status === "pending") ||
                    Object.values(state.stopReceipts).some(
                        (receipt) => receipt.status === "pending",
                    )
                ) {
                    hasPending = true;
                    break;
                }
            }

            if (!hasPending) {
                return true;
            }

            await this.peerMutations.recoverPendingMutations(linkId, options);

            return true;
        } catch (error) {
            if (!this.isClosingError(error)) {
                this.#log(`Pending peer mutations could not be reconciled: ${describe(error)}`);
            }

            return false;
        }
    }

    #stopPeerDirectListener(): void {
        const op = this.#peerDirectListener.stop().catch((error) => {
            if (!this.isClosingError(error)) {
                this.#log(`Direct peer listener stop failed: ${describe(error)}`);
            }
        });

        this.#peerLifecycleOps.add(op);
        void op.finally(() => {
            this.#peerLifecycleOps.delete(op);
        });
    }

    #onPeerLifecycleEvent(event: PeerLifecycleEvent): void {
        if (event.kind === "service.disabled" || event.kind === "service.faulted") {
            this.#stopPeerDirectListener();
        }

        if (this.#closing !== undefined || this.#closingStarted || this.harness === undefined) {
            return;
        }

        if (event.kind === "service.enabled") {
            return;
        }

        if (event.kind === "service.disabled") {
            this.#peerExternalServeDiscovery.invalidate();
            this.#peerEvents?.dispose();
            this.#peerEvents = undefined;
            this.#peerApprovals?.dispose();
            this.#peerApprovals = undefined;
            this.#peerRunOutcomes?.dispose();
            this.#peerRunOutcomes = undefined;
            this.#peerReportSender?.handleLifecycleEvent(event);
            this.#disposePeerReports();
            this.refreshPeerWorkerViews(true);
            void this.#trackPeerLifecycleOp(async () => {
                if (this.peersEnabled || this.#peers?.generation !== event.generation) {
                    return;
                }

                await pruneInvalidPeerQueues(this);

                if (this.peersEnabled || this.#peers?.generation !== event.generation) {
                    return;
                }

                await this.#recoverPendingPeerMutationsIfAny(undefined, {
                    waitForTask: false,
                    repairOrExpireOnly: true,
                });
            });

            return;
        }

        if (event.kind === "service.faulted") {
            this.#peerExternalServeDiscovery.invalidate();
            this.#peerEvents?.abortAllPollers();
            this.#peerApprovals?.dispose();
            this.#peerApprovals = undefined;
            this.#peerRunOutcomes?.abortAllPollers();
            this.#peerReportSender?.handleLifecycleEvent(event);
            this.#disposePeerReports();
            this.refreshPeerWorkerViews(true);
            void this.#trackPeerLifecycleOp(async () => {
                if (
                    this.#peers?.generation !== event.generation ||
                    this.#peers.storageFaulted !== true
                ) {
                    return;
                }

                await pruneInvalidPeerQueues(this);

                if (
                    this.#peers?.generation !== event.generation ||
                    this.#peers.storageFaulted !== true
                ) {
                    return;
                }

                await this.#recoverPendingPeerMutationsIfAny(undefined, {
                    waitForTask: false,
                    repairOrExpireOnly: true,
                });
            });

            return;
        }

        if (event.kind === "link.limits_updated") {
            if (!event.tightened) {
                return;
            }

            this.#peerEvents?.abortLinkPollers(event.linkId);
            this.#peerApprovals?.invalidateLink(event.linkId);
            this.#peerRunOutcomes?.abortLinkPollers(event.linkId);

            if (!this.#explicitPeerLifecycleLinks.has(event.linkId)) {
                void this.#trackPeerLifecycleOp(async () => {
                    if (this.#peers?.generation !== event.generation) {
                        return;
                    }

                    await pruneInvalidPeerQueues(this, { linkId: event.linkId });
                });
            }

            return;
        }

        if (event.kind === "link.narrowed" || event.kind === "link.revoked") {
            this.#peerEvents?.abortLinkPollers(event.linkId);
            this.#peerApprovals?.invalidateLink(event.linkId);
            this.#peerRunOutcomes?.abortLinkPollers(event.linkId);
            this.#peerReportSender?.handleLifecycleEvent(event);

            if (!this.#explicitPeerLifecycleLinks.has(event.linkId)) {
                void this.#trackPeerLifecycleOp(async () => {
                    if (this.#peers?.generation !== event.generation) {
                        return;
                    }

                    await pruneInvalidPeerQueues(this, { linkId: event.linkId });

                    if (event.kind === "link.revoked") {
                        await this.#peerRunOutcomes?.retireLink(event.linkId);
                    }
                });
            }

            return;
        }

        if (event.kind === "link.expired") {
            this.#peerEvents?.abortLinkPollers(event.linkId);
            this.#peerApprovals?.invalidateLink(event.linkId);
            this.#peerRunOutcomes?.abortLinkPollers(event.linkId);
            this.#peerReportSender?.handleLifecycleEvent(event);

            if (!this.#inExplicitPeerExpiry) {
                void this.#trackPeerLifecycleOp(async () => {
                    if (this.#peers?.generation !== event.generation) {
                        return;
                    }

                    await pruneInvalidPeerQueues(this, { linkId: event.linkId });
                    await this.#peerRunOutcomes?.retireLink(event.linkId);

                    if (event.triggeredByTimer && this.#peers?.generation === event.generation) {
                        await this.#recoverPendingPeerMutationsIfAny(event.linkId, {
                            waitForTask: false,
                        });
                    }
                });
            }

            return;
        }

        if (event.kind === "outgoing.revoked" || event.kind === "outgoing.expired") {
            this.#peerReportsInbox?.purgeLink(event.linkId);
            this.refreshPeerWorkerViews();
        }
    }

    #startPeerReports(service: PeerService): void {
        this.#disposePeerReports();

        const localPeerId = service.publicIdentity().id;

        this.#peerReportsInbox = new PeerReportsInbox({
            dataDir: this.dataDir,
            localPeerId,
            clock: { now: () => this.now() },
        });
        this.#peerReportSender = new PeerReportSender({
            dataDir: this.dataDir,
            service,
            transport:
                this.#peerTransport ??
                createNodePeerTransport({
                    allowLoopbackPeerPin: this.#peerAllowLoopbackPeerPin,
                    clock: { now: () => this.now() },
                }),
            source: createAppReportSourceAdapter(this),
            clock: { now: () => this.now() },
            timers: this.#peerTimers,
            ...this.#peerReportSenderOptions,
        });
    }

    #disposePeerReports(): void {
        this.#peerReportSender?.dispose();
        this.#peerReportSender = undefined;
        this.#peerReportsInbox?.dispose();
        this.#peerReportsInbox = undefined;
    }

    #ensurePeerService(): PeerService {
        if (this.#peers === undefined) {
            let displayName = "Pi Pocket";

            try {
                displayName = validatePeerDisplayName(
                    this.#peerDisplayName ?? hostname(),
                    "Server display name",
                );
            } catch {
                // Fall back to a safe one-line default if the OS hostname contains invalid chars.
            }

            this.#peers = new PeerService({
                dataDir: this.dataDir,
                displayName,
                clock: { now: () => this.now() },
                allowLoopbackPeerPin: this.#peerAllowLoopbackPeerPin,
                ...(this.#peerTimers === undefined ? {} : { timers: this.#peerTimers }),
                hiddenValues: this.hidden,
                defaultModels: () => this.config.subagentModels,
                validateFolderBindings: (bindings) =>
                    validatePeerFolderBindings(bindings, {
                        isWorkspaceUri: (path) => this.workspaceScheme(path) !== undefined,
                        checkLocalDirectory: (path) => this.workspace.checkDirectory(path),
                    }),
                defaultFolderBindings: () => this.configuredPeerFolderBindings(),
                fallbackStartupFolderBindings: () => this.peerFolderBindings(),
                inspectWorktreeRepoRoot: (dir) => inspectEligibleLocalGitRepoRootSync(dir).eligible,
                onLifecycleEvent: (event) => this.#onPeerLifecycleEvent(event),
            });
        }

        return this.#peers;
    }

    // ─── Shutdown ───────────────────────────────────────────────────────────

    /** Whether `close()` has started tearing down this server. */
    get isClosing(): boolean {
        return this.#closingStarted;
    }

    close(): Promise<void> {
        this.#closingStarted = true;
        this.#pendingPromotions.length = 0;
        this.#closing ??= (async () => {
            // Snapshot registered providers before `loader.close()`, which may unregister them during module dispose.
            const providersToShutdown = new Set<WorkspaceProvider>();

            for (const registrations of this.#workspaceProviders.values()) {
                for (const { provider } of registrations) {
                    if (typeof provider.shutdown === "function") {
                        providersToShutdown.add(provider);
                    }
                }
            }

            clearTimeout(this.#sessionsTimer);
            clearTimeout(this.#usageTimer);
            clearTimeout(this.#pipTuneTimer);
            clearTimeout(this.#moveUpTimer);
            clearTimeout(this.#planExpiryTimer);
            this.#pendingMoveUp.clear();
            clearInterval(this.#seenPruneTimer);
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
            this.#unsubscribeApprovals?.();
            this.#unsubscribeBrowsers?.();
            this.#unsubscribeOwnerChange?.();
            this.guard.close();
            this.localClassifier.close();
            this.#peerEvents?.dispose();
            this.#peerEvents = undefined;
            this.#peerApprovals?.dispose();
            this.#peerApprovals = undefined;
            await this.#peerRunOutcomes?.flushPendingWrites();
            this.#peerRunOutcomes?.dispose();
            this.#peerRunOutcomes = undefined;
            this.#disposePeerReports();
            this.#peerClient?.clearCaches();
            this.#peerExternalServeDiscovery.invalidate();
            await this.#peerDirectListener.stop();
            this.peerAgentRead.clear();
            this.#peers?.dispose();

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
                Promise.all([cleaned, this.flushPeerLifecycle()]),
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

                // Unsubscribe commit & run-end listeners only after storage stops accepting commits so no late
                // commit during shutdown slips through unobserved.
                this.#unsubscribeCommits?.();
                this.#unsubscribeRunEnds?.();
                storageClosed = true;

                for (const env of this.#envs.values()) {
                    await env.cleanup(context);
                }
            } finally {
                // After the harness: a workspace tool call or browser call cut off by the stop resumes as interrupted,
                // not as failed.
                await this.#shutdownWorkspaceProviders(providersToShutdown);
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
