/**
 * Pi Pocket's public extension API: what a module gets on the server (`Host`, `Web`, `CommandContext`), and what its
 * browser module gets in the app (`Pocket`).
 *
 * Import these types with `import type`. Node erases that import, so it has no effect when the module runs. Do not use
 * `import { type … }`: the gallery's check reads it as an import that runs.
 *
 * ```ts
 * import type { Host, Web } from "./_pocket.d.ts";
 * ```
 *
 * `@since` gives the first Pi Pocket release that has a member. `@experimental` marks a member that can change in any
 * release. A member without it is stable. The reference is in `docs/extensions/reference/`. `test/public-types.ts`
 * fails when this file and Pi Pocket's code do not agree.
 */
import type { Context } from "@earendil-works/chord/context";
import type { AgentRuns, LinkedSupervision } from "pi-pocket/api/agents";
import type { CardsApi } from "pi-pocket/api/cards";
import type { RelayApi } from "pi-pocket/api/relay";
import type { AgentFacetOptions, AgentRpcHandler } from "pi-pocket/api/agent-facet";
import type {
    KnotInterfaceSpec,
    KnotsApi,
    KnotSummary,
    KnotTypeHandle,
    KnotTypeSpec,
} from "pi-pocket/api/knots";
import type { OwnedQueryDef, OwnedStore, OwnedStoreSpec } from "pi-pocket/api/owned-store";
import type { PocketData, WebData } from "pi-pocket/api/data";
import type {
    PocketQueryWatchHandle,
    RecordQueryResultV2,
    RecordQueryV2,
} from "pi-pocket/api/records-v2";
import type {
    Api,
    ClassifierAnswer,
    ClassifierQuestion,
    ImageContent,
    Model,
    ModelThinkingLevel,
    Provider,
} from "@earendil-works/pi-ai";
import type { ProviderConfig, Skill } from "@earendil-works/pi-coding-agent";
import type {
    AnyTask,
    CompactionResult,
    ConversationDocToken,
    ConversationId,
    DocumentReader,
    Extension,
    JsonObject,
    ModelRef,
    TaskId,
    Tx,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type {
    ComponentChildren,
    ComponentType,
    Fragment,
    FunctionComponent,
    h,
    VNode,
} from "preact";
import type {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useReducer,
    useRef,
    useState,
} from "preact/hooks";

// ─── Common ──────────────────────────────────────────────────────────────────

/**
 * A person's role in Pi Pocket.
 * @since 0.14.0
 */
export type Role = "owner" | "guest" | "viewer";

/**
 * A person: who sent a request, ran a command, or uses a tab.
 * @since 0.14.0
 */
export interface Person {
    /**
     * The person's id.
     * @since 0.14.0
     */
    readonly id: string;
    /**
     * The person's name, as the app shows it.
     * @since 0.14.0
     */
    readonly name: string;
    /**
     * The person's role.
     * @since 0.14.0
     */
    readonly role: Role;
}

/**
 * How important a notice is.
 * @since 0.1.0
 */
export type NoticeLevel = "info" | "warning" | "error";

// ─── The module ──────────────────────────────────────────────────────────────

/**
 * A module: one `.ts` file in the drop-in folder (or `src/server/extensions/`) that default-exports a setup function.
 * @since 0.1.0
 */
export interface Module {
    /**
     * Sets up the module. Returns its extensions: one, a list, or nothing when it only adds to the app. It can be async.
     * @since 0.1.0
     */
    default(
        host: Host,
        web: Web,
    ): Extension | readonly Extension[] | void | Promise<Extension | readonly Extension[] | void>;
    /**
     * The version of the extension API that the module needs. An older Pi Pocket does not set it up.
     * @since 0.14.0
     */
    pocketApi?: number;
    /**
     * True: the module's extensions also go to PiP's conversation, while the module is on. An extension with an
     * `afterRun` hook cannot go there: the module is refused. An older Pi Pocket ignores it.
     * @since 0.33.0
     * @experimental
     */
    pip?: boolean;
}

/**
 * Pi Pocket's options on a tool definition, beside Pi Durable's own. See the Tools guide.
 * @since 0.29.0
 * @experimental
 */
export interface ToolOptions {
    /**
     * Give this tool to every subagent, even one started with a tool list, while its extension runs there.
     * @since 0.29.0
     * @experimental
     */
    readonly subagents?: "always";
    /**
     * Ask Codemode to call this tool through Durable's `executeTool` with its own persisted task and hooks.
     * Only for tools already callable from scripts. Does not grant access or make a tool replay-safe.
     * @since 1.0.0
     * @experimental
     */
    readonly codemode?: "durable";
}

// ─── The host ────────────────────────────────────────────────────────────────

/**
 * An execution provider for one workspace URI scheme.
 * @since 0.28.0
 * @experimental
 */
export interface WorkspaceProvider {
    /** @experimental @since 0.28.0 */
    env(cwd: string): ExecutionEnv;
    /** @experimental @since 0.28.0 */
    resolveCwd(cwd: string, signal?: AbortSignal): Promise<string>;
    /**
     * Marks workspaces of this scheme as untrusted sandboxes enforced by core: blocks host tools and host browser,
     * skips host `commandEnv` injection, restricts memory writes to session scope, and forbids moving across the
     * isolation boundary.
     * @experimental @since 0.31.0
     */
    readonly isolated?: boolean;
    /**
     * Called when no active session remains on `cwd` (after archive or removal) so the provider can stop or clean up
     * resources for that workspace.
     * @experimental @since 0.31.0
     */
    disposeWorkspace?(cwd: string): Promise<void> | void;
    /**
     * Returns a human-readable reason when `cwd` can no longer accept work (for example, after a sandbox is deleted),
     * or `undefined` while the workspace is available.
     * @experimental @since 0.31.0
     */
    unavailable?(cwd: string): string | undefined;
}

/**
 * What one `host.classify` call takes: what the model judges, and what it answers.
 * @since 0.31.0
 * @experimental
 */
export interface ClassifyRequest {
    /**
     * The classifier model, `provider/modelId`; the id may hold more slashes. A chat model is refused. Left out, or
     * empty, the call uses the classifier model the owner chose in Providers, and throws when there is none.
     * @since 0.31.0
     * @experimental
     */
    model?: string;
    /**
     * What the model judges.
     * @since 0.31.0
     * @experimental
     */
    state: Record<string, unknown>;
    /**
     * Images judged together with `state`. Only classifier models whose input accepts images answer them.
     * @since 0.31.0
     * @experimental
     */
    images?: ImageContent[];
    /**
     * What it answers, by question id, with the shapes of pi-ai's `ClassifierQuestion`: a choice, a score, or
     * yes/no. At least one.
     * @since 0.31.0
     * @experimental
     */
    questions: Record<string, ClassifierQuestion>;
}

/**
 * What the app gives a module: the first argument of its default export. The host stays the same while modules reload.
 * It changes only when the server restarts.
 * @since 0.1.0
 */
export interface Host {
    /**
     * Pi Pocket's data folder.
     * @since 0.1.0
     */
    readonly dataDir: string;
    /**
     * The running server's Pi Pocket package version, not the extension API level.
     * @since 0.16.0
     */
    readonly pocketVersion: string;
    /**
     * Local metadata for an exact provider/modelId, without network or sign-in information.
     * @since 0.16.0
     */
    modelInfo(spec: string):
        | {
              model: ModelRef;
              name: string;
              thinkingLevels: ModelThinkingLevel[];
              /** @since 0.20.0, tokens; 0 when unknown */
              contextWindow?: number;
              /** @since 0.20.0, dollars per million tokens; left out when unknown or free */
              cost?: { input: number; output: number };
          }
        | undefined;
    /**
     * Pi's own folder, usually `~/.pi/agent`.
     * @since 0.1.0
     */
    readonly agentDir: string;
    /**
     * The extra skill folders in Pi's settings.
     * @since 0.1.0
     */
    skillPaths(): string[];
    /**
     * Pi's skills for a session that works in `cwd`, from all the places where Pi looks.
     * @since 0.12.0
     */
    skills(cwd: string): Skill[];
    /**
     * The project's `AGENTS.md` files and Pi's skills for a session that works in `cwd`, as Pi's own prompt has them. A
     * project that the owner does not trust gives none of its own. A folder that does not answer holds this call, not
     * the server, and the session says so. A part that fails is its error.
     * @since 1.0.0
     * @experimental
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
     * A number that changes when someone answers "trust this project?", also in Pi's own CLI: what `projectPrompt` gave
     * before is then out of date. Rejects while Pi's folder does not answer.
     * @since 1.0.0
     * @experimental
     */
    trustRevision(): Promise<number>;
    /**
     * Finds a model by `provider/modelId` (or a model id alone) that is signed in and whose sign-in works. Throws an
     * error when there is none. The error names no other models.
     * @since 0.1.0
     */
    resolveModel(spec: string): ModelRef;
    /**
     * The models that the owner lets subagents use, as `provider/modelId`. Empty by default.
     * @since 0.13.1
     */
    subagentModels(): readonly string[];
    /**
     * Why Pi cannot use a model now (not known, not signed in, or the sign-in expired), or undefined when it can. With
     * `fresh`, it asks the provider again first.
     * @since 0.13.1
     */
    modelProblem(ref: ModelRef, fresh?: boolean): Promise<string | undefined>;
    /**
     * The classifier model the owner chose in Providers, as `provider/modelId`, or undefined when none is chosen. Pi
     * Pocket names no classifier on its own.
     * @since 0.31.0
     * @experimental
     */
    classifierModel(): string | undefined;
    /**
     * One classifier-model call: typed `questions` about `state`, answered by the classifier that `request.model` names
     * (TypeSafe's Jev, Cloudflare's Clef, OpenAI's GPT-6 Luna), or by the owner's chosen classifier when it names
     * none. It runs through Pi's model runtime with the owner's stored provider sign-ins and keys, exactly as a
     * session's own model calls do. It throws when no classifier is named or chosen, when the model is not a
     * classifier here, when its provider has no stored sign-in or key, or when the call fails. It never wakes a
     * session.
     * @since 0.31.0
     * @experimental
     */
    classify(request: ClassifyRequest): Promise<Record<string, ClassifierAnswer>>;
    /**
     * Registers a model provider with Pi's model runtime, as a Pi extension does. `config` is Pi's own provider
     * configuration, including the models it starts with and how it refreshes them. The last registration of a name
     * wins. The return value removes it again and puts back the registration before it; pass it to `web.onDispose`. A
     * removal of a registration that is not the last one changes nothing.
     * @since 0.20.0
     * @experimental
     */
    registerModelProvider(provider: string, config: ProviderConfig): () => void;
    /**
     * Registers a provider that answers model requests itself: pi-ai's `Provider`, as its `createProvider` makes one.
     * Use it for models that another program on this computer runs. Use `registerModelProvider` for an address with an
     * API that Pi knows. Registrations of a name replace each other in the same way. The return value removes this one:
     * pass it to `web.onDispose`.
     * @since 1.0.0
     * @experimental
     */
    registerNativeProvider(provider: Provider, options?: NativeProviderOptions): () => void;
    /**
     * Says what came with an answer about the limits of the account, for the owner's Usage panel. `provider` is the id
     * of a provider that `registerNativeProvider` got with `usage`; for any other, or while `available()` gives `false`,
     * nothing happens. `limits` need not name each limit: one with a `model` that it leaves out stays until its
     * `resetAt`.
     * @since 1.0.0
     * @experimental
     */
    reportUsage(provider: string, limits: readonly UsageLimit[]): void;
    /**
     * Where a request to a provider comes from, by the `sessionId` in the options of its stream: the conversation whose
     * run or compaction sends it now. `undefined` for any other request, such as one for a title.
     * @since 1.0.0
     * @experimental
     */
    requestPlace(sessionId: string): Promise<RequestPlace | undefined>;
    /**
     * An environment for a program that a module starts, made from `env` (most often `process.env`): without the
     * variables that are there for Pi Pocket's own server alone, as the commands of agents have it.
     * @since 1.0.0
     * @experimental
     */
    agentEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
    /**
     * Installs the version of `onnxruntime-node` that Pi Pocket pins, for a module's local model, and resolves to its
     * folder: `models/<name>/runtime` in the data folder. No install script runs. `request` is the owner's request to a
     * route of the module: core checks it again, and nobody else can install.
     * @since 1.0.0
     * @experimental
     */
    installOnnxRuntime(request: WebRequest, install: OnnxRuntimeInstall): Promise<string>;
    /**
     * Registers an execution provider for a workspace URI scheme.
     * @since 0.28.0
     * @experimental
     */
    registerWorkspaceProvider(scheme: string, provider: WorkspaceProvider): () => void;
    /**
     * Shapes the request every model call sends: `shape` returns a replacement payload, or undefined to keep it. It runs
     * after Pi and the caller shaped the request, closest to the wire. The return value stops the shaping.
     * @since 0.18.0
     * @experimental
     */
    shapeModelRequests(
        shape: (payload: unknown, model: Model<Api>) => unknown | undefined,
    ): () => void;
    /**
     * The id of the person that Pi works for in a session now: the person whose message started its current work.
     * @since 0.3.0
     */
    requesterOf(conversationId: ConversationId): string | undefined;
    /**
     * Read-only, redacted approval snapshots and events, filtered for a source session's requester and whole audience.
     * No approval or denial methods. Check for this member on older servers.
     * @since 0.30.0
     * @experimental
     */
    readonly pendingApprovals: PendingApprovals;
    /**
     * Ask for a decision about a running call or restrict nested requests. No power to decide.
     * @since 1.0.0
     * @experimental
     */
    readonly approvals: import("pi-pocket/api/approvals").ToolApprovals;
    /**
     * Replace hidden values in text for this conversation. Does not identify arbitrary secrets.
     * @since 1.0.0
     * @experimental
     */
    redactHidden(text: string, conversationId: ConversationId): string;
    /**
     * The conversation's current working folder or workspace URI.
     * @since 0.28.0
     * @experimental
     */
    cwdOf(conversationId: ConversationId): string;
    /**
     * Schedule messages for the caller's session and recover this provider's tasks.
     * @since 1.0.0
     * @experimental
     */
    readonly schedules: import("pi-pocket/api/messages").ScheduleActions;
    /**
     * Manage checked pull request and repository watches with provider-local recovery.
     * @since 1.0.0
     * @experimental
     */
    readonly watches: import("pi-pocket/api/messages").WatchActions;
    /**
     * Actions for the owner's active PiP and recovery of this provider's tasks.
     * @since 1.0.0
     * @experimental
     */
    readonly pip: import("pi-pocket/api/messages").PipActions;
    /**
     * The role of a person by id: `"owner"`, `"guest"`, or `"viewer"`. It is `undefined` for an id that is not a person here.
     * @since 0.27.0
     * @experimental
     */
    roleOf(personId: string): Role | undefined;
    /**
     * Whether only the owner can see this conversation now. This checks the audience, not the requester.
     * @since 1.0.0
     * @experimental
     */
    ownerOnlySession(conversationId: ConversationId): boolean;
    /**
     * Whether a person may steer Pi in a session now, by core's own rules. Read only: it gives no access. Check it
     * again before work that waited.
     * @since 1.0.0
     * @experimental
     */
    canSteer(conversationId: ConversationId, personId: string | undefined): boolean;
    /**
     * In a commit: whether a person may drive a session now. They may steer it, and while Take turns is on they have the
     * wheel. Read only: it gives no access. A commit that waits for others gets the answer of its own time.
     * @since 1.0.0
     * @experimental
     */
    canDrive(
        tx: Tx,
        conversationId: ConversationId,
        personId: string | undefined,
    ): Promise<boolean>;
    /**
     * Whether a session can keep a draft of a plan: a main session, never a worker, a subagent, PiP, or a session in
     * Freehand.
     * @since 1.0.0
     * @experimental
     */
    canDraftPlan(conversationId: ConversationId): boolean;
    /**
     * Whether a tool's name is one that Pi Pocket keeps for itself, with its module on or off. Another module can wrap
     * such a tool, so do not trust what its annotations say.
     * @since 1.0.0
     * @experimental
     */
    isBuiltInTool(name: string): boolean;
    /**
     * Listens to what happens in the app: sessions made, renamed, and archived, messages people send to Pi, and runs that start and end. Returns how to stop: pass it to `web.onDispose`. PiP's conversations send none.
     * @since 0.22.0
     * @experimental
     */
    on<E extends AppEventName>(event: E, listener: (data: AppEvents[E]) => unknown): () => void;
    /**
     * Asks the person Pi works for on a card in the session: their answer, with what they typed, goes to the extension, never to Pi or into the transcript. Do not keep the values in a memo or a document.
     * @since 0.22.0
     * @experimental
     */
    ask(request: AskRequest, context: Context): Promise<AskAnswer>;
    /**
     * Hides a value from what Pi and people read: command output as it streams, each tool's result, and people's messages to Pi. It shows as `[label]`. Returns how to stop: pass it to `web.onDispose`.
     * @since 0.22.0
     * @experimental
     */
    hide(value: HiddenValue): () => void;
    /**
     * Adds environment variables to the commands that run in sessions (bash, `!` commands, checks), chosen for each command. Returns how to stop: pass it to `web.onDispose`.
     * @since 0.22.0
     * @experimental
     */
    commandEnv(provider: CommandEnvProvider): () => void;
    /**
     * Adds a note for the model right after a person's message, as a separate entry of the transcript: `annotate` returns its text, or undefined for none. The note is stored once, in the same commit as the message, and stays in context like any entry. Only a message placed at once (an idle conversation with nothing queued) gets notes. `name` (1 to 60 letters, digits, `.`, `_`, `:`, `-`) shows with each note, and the model reads `Note from extension <name>:` before each note's text. Returns how to stop: pass it to `web.onDispose`.
     * @since 0.30.0
     * @experimental
     */
    annotateTurns(name: string, annotate: TurnAnnotator): () => void;
    /**
     * A session's browser page, the one Pi and people use: opened when `open` is true, else only when it is open already. Undefined while the Browser module is off.
     * @since 0.22.0
     * @experimental
     */
    browser(
        conversationId: ConversationId,
        options?: { open?: boolean },
    ): Promise<BrowserPageHandle | undefined>;
    /**
     * Reports something to the server log and to the app. With `conversationId` (since 0.13.1), only that session's
     * tabs show it.
     * @since 0.1.0
     */
    notice(level: NoticeLevel, message: string, conversationId?: ConversationId): void;
    /**
     * Why Pi cannot start work in a session when nobody asked for it (a spend limit), or undefined when it can.
     * @since 0.12.0
     */
    heldBack(conversationId: ConversationId): string | undefined;
    /**
     * Calls `listener` when the owner changes a spend limit. Returns a function that stops it.
     * @since 0.12.0
     */
    onLimitsChanged(listener: () => void): () => void;
    /**
     * Delivers data from outside (a chat message, a feed's item) to an existing session, or to PiP, as a message from a
     * person: fenced, with their instructions first, once for each key, within a limit. Webhooks use the same path.
     * Undefined on an older server.
     * @since 0.29.0
     * @experimental
     */
    readonly inbox?: InboxApi;
    /**
     * Validated conversation cards bound to the current tool call.
     * @since 1.0.0
     * @experimental
     */
    readonly cards: CardsApi;
    /**
     * A module-scoped relay. Core retains private connector configuration, route proofs and delivery permissions.
     * @since 1.0.0
     * @experimental
     */
    readonly relay: RelayApi;
    /**
     * Sessions that a session starts and sends messages to, as Agent Teams does.
     * @since 0.14.0
     * @experimental
     */
    readonly linkedSessions: LinkedSessions;
    /**
     * Delegate and supervise a session's own children from a live Durable invocation.
     * @since 1.0.0
     * @experimental
     */
    readonly agentRuns: AgentRuns;
    /**
     * Starts an ordinary top-level session, the same kind New session makes, for the person Pi works for in the source.
     * @since 0.28.0
     * @experimental
     */
    readonly sessions: Sessions;
    /**
     * Compacts a session's context for the person Pi works for there, with the checks of a person's compaction.
     * Check that it is there on an older server.
     * @since 0.33.0
     * @experimental
     */
    readonly compaction: Compaction;
    /**
     * Widget versions, reports and shared state, as the requester of a tool call.
     * @since 1.0.0
     * @experimental
     */
    readonly widgets: import("pi-pocket/api/widgets").Widgets;
    /**
     * Versioned pages and assets for this tool or conversation request, including personal state and design notes.
     * @since 1.0.0
     * @experimental
     */
    readonly artifacts: import("pi-pocket/api/artifacts").Artifacts;
    /**
     * Local design system operations and isolated renderers. No browser transport or arbitrary folder access.
     * @since 1.0.0
     * @experimental
     */
    readonly design: import("pi-pocket/api/design").Design;
    /**
     * Runs and counts the check of a session's goal ("Done when"), for the module that provides `goals`.
     * @since 1.0.0
     * @experimental
     */
    readonly goals: GoalChecks;
    /**
     * Lessons that Pi keeps across sessions. A module reads those in force and proposes changes; only the owner approves.
     * @since 1.0.0
     * @experimental
     */
    readonly memory: Lessons;
    /**
     * Earlier turns of the session that a tool call runs in, for the module that provides `transcript-recall`.
     * @since 1.0.0
     * @experimental
     */
    readonly transcriptRecall: TranscriptRecall;
    /**
     * Shows a change of the app (a drop-in, a theme, or one layout item) in the owner's tab that asked for it, and
     * returns what Pi can say about it. Core checks that the owner wrote the message that this call answers. A drop-in
     * that is off waits for the owner's tap on its own card. The tab gets an Undo.
     * @since 1.0.0
     * @experimental
     */
    applyCustomization(
        change: CustomizationChange,
        call: ToolCallRef,
        context: Context,
    ): Promise<string>;
    /**
     * Looks whether a drop-in that is on runs its files as they are on disk, and whether the owner's tab that asked
     * started that version. It changes nothing. Core makes the same checks of who asks as `applyCustomization`. The
     * text starts with 1 of `ready`, `stale`, `not_ready`, `wrong_url`, `not_applied`, and `unknown`, after the words
     * `Requesting tab, extension check:`. An older Pi Pocket does not have this member: look for it first, and do not
     * apply the drop-in in its place.
     * @since 1.0.0
     * @experimental
     */
    checkExtension(file: string, call: ToolCallRef, context: Context): Promise<string>;
    /**
     * For several files of one drop-in, call `begin` before writing. Edit only the draft at the returned path.
     * `apply` tries the complete draft (browser setup in the asking tab only), then puts both parts and files live
     * together. A new or off drop-in needs `summary` and the owner's tap before evaluation. An enabled one needs no
     * new tap and keeps its view choices. On `apply` only, optional `id: "view:<local-id>"` checks a new mount of
     * that view or layer in the asking tab after publication, not appearance or interaction. No receipt means unknown.
     * `undo` puts the previous files back once, not data or direct effects. Core checks who asks as for
     * `applyCustomization`. Look for the member first: older hosts can lack it or ignore `id`.
     * @since 1.0.0
     * @experimental
     */
    stageExtension(
        file: string,
        action: "begin" | "apply" | "undo",
        call: ToolCallRef,
        context: Context,
        summary?: string,
        id?: string,
        transformation?: string,
    ): Promise<string>;
    /**
     * Ask the owner to install, update or remove an npm extension. Never installs its peers automatically.
     * @since 1.0.0
     * @experimental
     */
    npmExtension?(
        spec: string,
        action: "install" | "update" | "remove",
        call: ToolCallRef,
        context: Context,
        transformation?: string,
    ): Promise<string>;
    /**
     * Depth, `depBuilder` on only: build one extension on this machine, with the owner's cards (a lockfile card, then
     * a card of the built files, or one combined card). Absent while the flag is off.
     * @since 1.0.0
     * @experimental
     */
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
    /**
     * Change an exact sorted list of enabled drop-ins with zero or more root shared ES helpers. Give both lists;
     * include all enabled consumers. A string names one existing helper with at least 2 consumers. `begin` copies
     * the files into an inert draft. `apply` always waits for the owner's tap in the tab that asked, on a card that
     * names the drop-ins and helper operations, with `summary` on it. `undo` puts all of the files from
     * before the last `apply` back, with a card and a tap of its own. After the tap, it loads all of them, has the tab
     * that asked try each browser part, and puts them live in one step, or changes nothing and throws. No code of the
     * change runs before the tap. What it does by itself after it is not taken back. Core makes the same checks of who
     * asks as `applyCustomization`. A Pi Pocket that cannot keep such a change whole does not have this member: look for
     * it first, and never call `stageExtension` in its place.
     * @since 1.0.0
     * @experimental
     */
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
     * @since 1.0.0
     * @experimental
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
    /**
     * Cleans up archived sessions, for the owner. Each member takes the request of an owner-only route.
     * @since 1.0.0
     * @experimental
     */
    readonly sessionCleanup: SessionCleanup;
    /**
     * The extension gallery, for the owner. Core checks each download against its pinned hash and installs it off.
     * @since 1.0.0
     * @experimental
     */
    readonly gallery: Gallery;
    /**
     * Updates of Pi Pocket itself. An install needs the owner's request, or the owner's own setting.
     * @since 1.0.0
     * @experimental
     */
    readonly updates: Updates;
    /**
     * Makes text from other places safe for Pi to read.
     * @since 0.14.0
     */
    readonly text: SafeText;
    /**
     * Fetches an address from outside (from Pi, a page, or a person) as `fetch` does, but refuses non-public ranges
     * and current local interface addresses. It checks literal addresses, every DNS answer, and each redirect.
     * Public addresses routed back into the network (NAT reflection or internal public ranges) are not detected.
     * A refusal throws an `Error` with a `code`: `"POCKET_NOT_PUBLIC"`, `"POCKET_TOO_LARGE"`, or
     * `"POCKET_REDIRECTS"`.
     * @since 0.20.0
     * @experimental
     */
    fetchPublic(url: string | URL, init?: PublicFetchInit): Promise<Response>;
    /**
     * The thinking levels, lowest first, with the names that models and sessions use.
     * @since 0.14.0
     */
    readonly thinkingLevels: readonly ModelThinkingLevel[];
    /**
     * Lancet Guard's verdict on a tool call. It decides nothing by itself: the module that asks blocks the call, or asks
     * a person with an approval.
     * @since 1.0.0
     * @experimental
     */
    readonly guard: Guard;
    /**
     * Commands that run in the background of a session, across server restarts: start, read, and stop them.
     * @since 1.0.0
     * @experimental
     */
    readonly background: Background;
    /**
     * A session's browser page for a tool call that runs now, with everything Pi's own `browser` tool does. It opens the
     * page. It throws while no module that is on offers the capability `browser`, and in an isolated workspace. The page
     * stops working when the call ends.
     * @since 1.0.0
     * @experimental
     */
    browserForCall(
        call: ToolCallRef,
        options: { restore?: boolean },
        context: Context,
    ): Promise<BrowserCallPage>;
    /**
     * One line about the running server, for Pi: when it started, whether a restart is needed, and how loaded the machine is.
     * @since 1.0.0
     * @experimental
     */
    runtimeFacts(): string;
    /**
     * The names of the tools that the modules that are on install now, built-in and drop-in.
     * @since 1.0.0
     * @experimental
     */
    toolNames(): string[];
    /**
     * Finds places inside a session's folder without holding the server: a folder that does not answer (a network disk)
     * fails in time.
     * @since 1.0.0
     * @experimental
     */
    readonly folderPlaces: FolderPlaces;
    /**
     * Loads a prebuilt native addon of the module that `web` belongs to, after checking it against its build receipt.
     * Present only while the depth feature `depBuilder` is on.
     * @since 1.0.0
     * @experimental
     * @deprecated Use `web.native(addonName)` (beta 5): this stays a working alias.
     */
    loadNativeAddon?<T = unknown>(web: Web, addonName: string): T;
    /**
     * Knots, checked against the live role of the request or tool call. Present only while the depth feature
     * `universalKnots` is on.
     * @since 1.0.0
     * @experimental
     */
    readonly knots?: KnotsApi;
}

/**
 * What a provider of `host.registerNativeProvider` tells about itself.
 * @since 1.0.0
 * @experimental
 */
export interface NativeProviderOptions {
    /**
     * For a provider whose sign-in is in another program on this computer. Pi Pocket then offers no sign-in of its own.
     * @since 1.0.0
     * @experimental
     */
    readonly signIn?: OutsideSignIn;
    /**
     * For a provider whose account has limits, such as a plan: the owner's Usage panel then shows what is left.
     * @since 1.0.0
     * @experimental
     */
    readonly usage?: ProviderUsage;
    /**
     * Ends what the provider holds, such as its processes. `removed`: the module was turned off or replaced, and no
     * request comes after those on their way. `stop`: the server ends, and the work that goes on is stored. End all of
     * it then, in 5 seconds at most.
     * @since 1.0.0
     * @experimental
     */
    close?(reason: "removed" | "stop"): void | Promise<void>;
}

/**
 * What is left of the limits of a provider's account.
 * @since 1.0.0
 * @experimental
 */
export interface ProviderUsage {
    /**
     * Whether the account has limits, as the provider last knew: Pi Pocket calls it often, so do not ask anything here.
     * With `true`, the owner can refresh the numbers. With `false`, such as after a sign-out or for a key that is billed
     * by use, Pi Pocket also drops the numbers it had. `undefined` means not known, and changes nothing.
     * @since 1.0.0
     * @experimental
     */
    available(): boolean | undefined;
    /**
     * Gives all limits now, without a request to a model. Pi Pocket calls it when the owner opens Usage or refreshes it,
     * at most once a minute, and stops after 10 seconds. An empty list means that the provider cannot say: the numbers
     * from before stay.
     * @since 1.0.0
     * @experimental
     */
    ask(signal: AbortSignal): Promise<readonly UsageLimit[]>;
}

/**
 * One limit of a provider's account: how much is used in a window of time.
 * @since 1.0.0
 * @experimental
 */
export interface UsageLimit {
    /**
     * The window's length in minutes, a whole number. It also names the limit: 300 shows as "5-hour window".
     * @since 1.0.0
     * @experimental
     */
    readonly minutes: number;
    /**
     * Percent used, from 0 to 100.
     * @since 1.0.0
     * @experimental
     */
    readonly used: number;
    /**
     * When the window resets, in epoch milliseconds.
     * @since 1.0.0
     * @experimental
     */
    readonly resetAt?: number;
    /**
     * For a limit of some models only: a word in the ids of those models, such as `opus`.
     * @since 1.0.0
     * @experimental
     */
    readonly model?: string;
    /**
     * True when the provider refuses requests for this limit now, whatever `used` says.
     * @since 1.0.0
     * @experimental
     */
    readonly reached?: boolean;
}

/**
 * A provider's sign-in in another program on this computer.
 * @since 1.0.0
 * @experimental
 */
export interface OutsideSignIn {
    /**
     * Asks that program again, as the Providers sheet opens. True when the sign-in changed, so that Pi Pocket loads the
     * provider's models again and forgets what it knew of the account's limits.
     * @since 1.0.0
     * @experimental
     */
    check(): Promise<boolean>;
    /**
     * The line of the provider's row in Providers, when the usual one would leave something out, such as what to do.
     * Pi Pocket shows its first 300 characters.
     * @since 1.0.0
     * @experimental
     */
    about?(): string | undefined;
    /**
     * What to do instead, for a person who signs in here.
     * @since 1.0.0
     * @experimental
     */
    readonly help: string;
}

/**
 * Where a request to a provider comes from: what `host.requestPlace` gives.
 * @since 1.0.0
 * @experimental
 */
export interface RequestPlace {
    /**
     * The conversation that sends it: a session's, or a subagent's.
     * @since 1.0.0
     * @experimental
     */
    readonly conversationId: ConversationId;
    /**
     * Its session: itself, or the one that its subagent works for.
     * @since 1.0.0
     * @experimental
     */
    readonly session: ConversationId;
    /**
     * The folder it works in, only when that is on this computer.
     * @since 1.0.0
     * @experimental
     */
    readonly folder?: string;
    /**
     * Whether a run of the conversation goes on now.
     * @since 1.0.0
     * @experimental
     */
    running(): boolean;
}

/**
 * What `host.installOnnxRuntime` installs for a module's local model.
 * @since 1.0.0
 * @experimental
 */
export interface OnnxRuntimeInstall {
    /**
     * The model's folder in `models/` of the data folder: 1 to 40 lowercase letters, digits, and `-`. Pi Pocket's own
     * models are refused.
     * @since 1.0.0
     * @experimental
     */
    readonly name: string;
    /**
     * What people call the model, for the words of an error.
     * @since 1.0.0
     * @experimental
     */
    readonly feature: string;
    /**
     * Stops the install.
     * @since 1.0.0
     * @experimental
     */
    readonly signal: AbortSignal;
}

/**
 * The task that a module's hook or tool runs in: pass its `api`. Core refuses one that ended, or of another session.
 * @since 1.0.0
 * @experimental
 */
export interface TaskRef {
    /**
     * The session.
     * @since 1.0.0
     * @experimental
     */
    readonly conversationId: ConversationId;
    /**
     * The running task.
     * @since 1.0.0
     * @experimental
     */
    readonly taskId: TaskId;
}

/**
 * Places inside a folder, for a module that works in a session's folder (`host.folderPlaces`). They are checked where
 * they really are: a link that leads out of `root` is refused.
 * @since 1.0.0
 * @experimental
 */
export interface FolderPlaces {
    /**
     * `folder`, relative to `root`, as a real path; left out: `root` itself. Throws when it is not a folder, or is
     * outside `root`.
     * @since 1.0.0
     * @experimental
     */
    folder(root: string, folder?: string): Promise<string>;
    /**
     * The place of `path`, absolute or relative to `root`. It can be a file that does not exist. The error of one
     * outside `root`, or of what is not a plain file, has a `status` for a route: 400, 403, or 404.
     * @since 1.0.0
     * @experimental
     */
    file(root: string, path: string): Promise<FilePlace>;
}

/**
 * Where a file is: as people read it, from the folder (`shown`), and its real path. `parent` is the real folder it is
 * in, left out when that is not there.
 * @since 1.0.0
 * @experimental
 */
export interface FilePlace {
    readonly shown: string;
    readonly file: string;
    readonly parent?: string;
    readonly exists: boolean;
}

/**
 * A tool call that runs now: pass the `api` that the tool's `execute` got. A durable task of a module passes its own
 * `conversationId` and `taskId`, and a name for the step as `callId`. Core checks that the task runs in that session.
 * @since 1.0.0
 * @experimental
 */
export interface ToolCallRef {
    readonly conversationId: ConversationId;
    readonly taskId: TaskId;
    readonly callId: string;
}

/**
 * Checks of a session's goal. The goal itself is `GoalDoc` in `pi-pocket/api/goals`: people set and clear it, and Lancet
 * Guard allowed its command then.
 * @since 1.0.0
 * @experimental
 */
export interface GoalChecks {
    /**
     * Runs the check of the session's goal in its folder, for 10 minutes at most. `command` must be the goal's own, as
     * the caller read it. Undefined, and nothing runs, when the goal changed, is not at work, or whoever set it cannot
     * steer the session now.
     * @since 1.0.0
     * @experimental
     */
    run(
        answer: TaskRef,
        command: string,
        context: Context,
    ): Promise<{ passed: boolean; code: number; tail: string } | undefined>;
    /**
     * Counts the check of one answer, once for each `answer.taskId`, and says where the goal stands. Undefined when the
     * goal is gone, or is another one by now.
     * @since 1.0.0
     * @experimental
     */
    record(
        answer: TaskRef,
        command: string,
        check: { passed: boolean; code: number; tail: string },
        context: Context,
    ): Promise<{ status: "working" | "met" | "gave-up"; tries: number; max: number } | undefined>;
}

/**
 * Where a lesson applies: its project, everywhere, or the rest of one session.
 * @since 1.0.0
 * @experimental
 */
export type LessonScope = "project" | "everywhere" | "session";

/**
 * A lesson, as Pi may read it: on one line, with no invisible characters.
 * @since 1.0.0
 * @experimental
 */
export interface Lesson {
    /** Short and stable: what changes or removes it. */
    readonly id: string;
    readonly text: string;
    readonly scope: LessonScope;
    /** The project's name, for the scope `project`. */
    readonly project?: string;
    /** It is not in force: it waits for the owner's approval. */
    readonly pending?: true;
    /** It is in force, and a change to it waits for the owner: other text, or forgetting it. */
    readonly proposed?: "text" | "forget";
}

/**
 * Lessons, as `host.memory` gives them. A change acts for the person that Pi works for in the call's session, and waits
 * for the owner. An error has a `status`: 404 for a lesson that is not there, 403, 409 when a list is full, or 413.
 * @since 1.0.0
 * @experimental
 */
export interface Lessons {
    /**
     * How many characters a lesson can have.
     * @since 1.0.0
     * @experimental
     */
    readonly maxText: number;
    /**
     * The lessons in force for a session that works in `cwd`, and its project's name, for a prompt section.
     * @since 1.0.0
     * @experimental
     */
    inForce(
        conversationId: ConversationId,
        cwd: string | undefined,
        signal?: AbortSignal,
    ): Promise<{ project?: string; lessons: readonly Lesson[] }>;
    /**
     * The lessons for the call's session. Of those that wait, only the ones that the same person asked for.
     * @since 1.0.0
     * @experimental
     */
    list(call: ToolCallRef, context: Context): Promise<readonly Lesson[]>;
    /**
     * Proposes a lesson, once for each call. With no project (PiP), the scope `project` is `everywhere`.
     * @since 1.0.0
     * @experimental
     */
    add(
        call: ToolCallRef,
        lesson: { text: string; scope?: LessonScope },
        context: Context,
    ): Promise<Lesson>;
    /**
     * Changes a lesson's text. `proposed`: the old text stays in force until the owner approves this one.
     * @since 1.0.0
     * @experimental
     */
    update(
        call: ToolCallRef,
        id: string,
        text: string,
        context: Context,
    ): Promise<{ lesson: Lesson; proposed: boolean }>;
    /**
     * Forgets a lesson. `proposed`: it stays in force until the owner approves.
     * @since 1.0.0
     * @experimental
     */
    remove(
        call: ToolCallRef,
        id: string,
        context: Context,
    ): Promise<{ lesson: Lesson; proposed: boolean }>;
}

/**
 * Earlier turns of a tool call's own session, never of another one. Core keeps the limits for each turn (the numbers are
 * in `pi-pocket/api/transcript-recall`), what a reset or an edit took out, hidden values, and the owner's choice about
 * other providers. It throws while no module provides `transcript-recall`.
 * @since 1.0.0
 * @experimental
 */
export interface TranscriptRecall {
    /**
     * Searches the session, newest first.
     * @since 1.0.0
     * @experimental
     */
    search(
        call: ToolCallRef,
        request: {
            query: string;
            mode?: "keywords" | "substring";
            role?: "all" | "user" | "assistant" | "toolResult";
            beforeEntryId?: number;
            afterEntryId?: number;
            snapshotEntryId?: number;
            limit?: number;
        },
        context: Context,
    ): Promise<{ text: string; details: JsonObject }>;
    /**
     * Reads one entry, with the visible ones around it.
     * @since 1.0.0
     * @experimental
     */
    read(
        call: ToolCallRef,
        request: {
            entryId: number;
            before?: number;
            after?: number;
            offset?: number;
            maxChars?: number;
        },
        context: Context,
    ): Promise<{ text: string; details: JsonObject }>;
}

/**
 * What a module that provides `transcript-recall` offers core: the owner's choices, from its own settings. While none
 * provides it, core indexes and cites nothing.
 * @since 1.0.0
 * @experimental
 */
export interface TranscriptRecallProvider {
    /** Whether a compaction's summary cites the turns that its points came from. */
    citations(): boolean;
    /** Whether turns recorded under another model provider can go to the current one. */
    crossProvider(): boolean;
}

/**
 * A change of the app for `host.applyCustomization`. `summary` says what changes, in a few words.
 * @since 1.0.0
 * @experimental
 */
export type CustomizationChange = { summary: string } & (
    | {
          kind: "extension";
          /** A drop-in, or one of Pi Pocket's own modules with a draft of the owner's edit. */
          file: string;
          /** On activation only: a new name, or the exact key returned for a previous member. */
          transformation?: string;
          /** On apply only: `view:<local-id>` requests one mount check in the submitting owner's tab. */
          id?: string;
          /** Take back an edit of one of Pi Pocket's own modules: 1 version, or to the installed one. */
          action?: "undo" | "original";
      }
    | { kind: "theme"; id: string }
    | {
          kind: "layout";
          slot: SlotName;
          id: string;
          action: "show" | "hide" | "earlier" | "later";
      }
);

/**
 * What became of one session in a cleanup. `why`: the reason when it was not done.
 * @since 1.0.0
 * @experimental
 */
export interface CleanupOutcome {
    readonly id: number;
    readonly done: boolean;
    readonly why?: string;
    readonly bytes?: number;
}

/**
 * Cleanup of archived sessions. Each member needs the live request of an owner-only route, and reads the person's role
 * again. `ids` come from a browser: core checks each one. A result typed `object` is JSON for the module's own screen.
 * @since 1.0.0
 * @experimental
 */
export interface SessionCleanup {
    /**
     * What a cleanup of these sessions would remove, and what stands in its way.
     * @since 1.0.0
     * @experimental
     */
    plan(request: WebRequest, ids: readonly unknown[]): Promise<readonly object[]>;
    /**
     * Removes the clean worktrees of these sessions.
     * @since 1.0.0
     * @experimental
     */
    cleanUp(request: WebRequest, ids: readonly unknown[]): Promise<readonly CleanupOutcome[]>;
    /**
     * Takes these sessions out of the app, and answers when it is done.
     * @since 1.0.0
     * @experimental
     */
    remove(
        request: WebRequest,
        ids: readonly unknown[],
    ): Promise<{ outcomes: readonly CleanupOutcome[] }>;
    /**
     * Starts `remove` as a job, for `job` to follow.
     * @since 1.0.0
     * @experimental
     */
    startRemove(request: WebRequest, ids: readonly unknown[]): object;
    /**
     * The removal at work now, or the last one, or null.
     * @since 1.0.0
     * @experimental
     */
    job(request: WebRequest): object | null;
    /**
     * How large the database is, and what a purge would free.
     * @since 1.0.0
     * @experimental
     */
    storage(request: WebRequest): Promise<object>;
    /**
     * Purges removed sessions from the database at the next start. `compact` also makes its file smaller.
     * @since 1.0.0
     * @experimental
     */
    schedulePurge(request: WebRequest, options?: { compact?: boolean }): Promise<object>;
    /**
     * Takes a scheduled purge back.
     * @since 1.0.0
     * @experimental
     */
    cancelPurge(request: WebRequest): { cancelled: boolean };
    /**
     * The worktrees and branches that Pi Pocket made and that are still there.
     * @since 1.0.0
     * @experimental
     */
    worktreeInventory(request: WebRequest): Promise<object>;
    /**
     * Deletes the branch that a released worktree of a session left, while it is still at `commit`.
     * @since 1.0.0
     * @experimental
     */
    deleteKeptBranch(request: WebRequest, sessionId: unknown, commit: unknown): Promise<void>;
    /**
     * The automatic cleanup of idle worktrees: the owner's choice, and its last run.
     * @since 1.0.0
     * @experimental
     */
    autoStatus(request: WebRequest): object;
    /**
     * Changes the owner's choice about the automatic cleanup.
     * @since 1.0.0
     * @experimental
     */
    setAuto(request: WebRequest, patch: { enabled?: unknown; idleDays?: unknown }): object;
    /**
     * What the automatic cleanup would remove now.
     * @since 1.0.0
     * @experimental
     */
    previewAuto(request: WebRequest, idleDays?: unknown): Promise<object>;
}

/**
 * The gallery. Each member but `check` needs the live request of an owner-only route, and reads the person's role again.
 * A result typed `object` is JSON for the module's own screen. An error has a `status`, with words for the owner.
 * @since 1.0.0
 * @experimental
 */
export interface Gallery {
    /**
     * The index's entries for this Pi Pocket, each with how it stands here. `fresh` reads the index again.
     * @since 1.0.0
     * @experimental
     */
    listing(request: WebRequest, fresh?: boolean): Promise<object>;
    /**
     * The extensions that the gallery installed.
     * @since 1.0.0
     * @experimental
     */
    installed(request: WebRequest): Promise<object>;
    /**
     * What a scan found that each entry's code reaches.
     * @since 1.0.0
     * @experimental
     */
    reach(request: WebRequest): Promise<object>;
    /**
     * An entry's files to read, as installed or from its pinned commit.
     * @since 1.0.0
     * @experimental
     */
    source(request: WebRequest, name: string): Promise<object>;
    /**
     * Installs the entry that the owner saw (`pin`), off.
     * @since 1.0.0
     * @experimental
     */
    install(request: WebRequest, name: string, pin: unknown): Promise<object>;
    /**
     * What an update would change, as a diff.
     * @since 1.0.0
     * @experimental
     */
    updatePreview(request: WebRequest, name: string): Promise<object>;
    /**
     * Applies the update that the owner saw (`pin`), while the extension is on or off as they saw it (`enabled`).
     * @since 1.0.0
     * @experimental
     */
    update(request: WebRequest, name: string, pin: unknown, enabled: unknown): Promise<object>;
    /**
     * Turns an extension off and removes its files, or moves a theme out of the way.
     * @since 1.0.0
     * @experimental
     */
    uninstall(request: WebRequest, name: string): Promise<void>;
    /**
     * Where a session can review an installed extension, and what it asks Pi.
     * @since 1.0.0
     * @experimental
     */
    review(request: WebRequest, name: string): Promise<{ cwd: string; prompt: string }>;
    /**
     * A draft of an index entry for one of the owner's drop-ins.
     * @since 1.0.0
     * @experimental
     */
    share(request: WebRequest, file: string): Promise<object>;
    /**
     * A draft of an index entry for one of the owner's themes.
     * @since 1.0.0
     * @experimental
     */
    shareTheme(request: WebRequest, id: string): Promise<object>;
    /**
     * The address of the index.
     * @since 1.0.0
     * @experimental
     */
    settings(request: WebRequest): Promise<{ index: string; default: string }>;
    /**
     * Changes the address of the index.
     * @since 1.0.0
     * @experimental
     */
    setIndex(request: WebRequest, address: unknown): Promise<{ index: string; default: string }>;
    /**
     * Reads the index again while something from it is installed, and tells the owner of a revoked version. For a timer.
     * @since 1.0.0
     * @experimental
     */
    check(): Promise<void>;
}

/**
 * A release of Pi Pocket.
 * @since 1.0.0
 * @experimental
 */
export interface Release {
    readonly tag: string;
    readonly version: string;
    readonly name: string;
    /** Markdown. Undefined when only the tag was found. */
    readonly notes?: string;
    readonly url?: string;
    readonly publishedAt?: string;
    readonly beta?: boolean;
    /** The notes have a warning. */
    readonly warning: boolean;
    /** The notes could not be read: there can be a warning in them. */
    readonly unread?: boolean;
}

/**
 * How this copy stands against the newest release.
 * @since 1.0.0
 * @experimental
 */
export interface UpdateStatus {
    readonly version: string;
    readonly installKind: "git" | "npm-global" | "npm-local" | "npx" | "unknown";
    readonly latest?: Release;
    readonly checkedAt?: number;
    /** Why the last look failed. */
    readonly error?: string;
    /** There is a newer release than this one. */
    readonly available: boolean;
    /** What stops an update now, in words for the owner. */
    readonly blockers: readonly string[];
    /** What to know before an update. */
    readonly cautions: readonly string[];
    /** Sessions that Pi works in now. */
    readonly busy: number;
    /** The step of an update at work. */
    readonly step?: string;
    /** The last update, and whether it worked. */
    readonly last?: { readonly ok: boolean; readonly toVersion: string; readonly message: string };
    /** The launcher can go back when the new version does not start. */
    readonly rollback: boolean;
}

/**
 * Updates of Pi Pocket itself. An error has a `status`, with words for the owner.
 * @since 1.0.0
 * @experimental
 */
export interface Updates {
    /**
     * How this copy stands, with no look at the network.
     * @since 1.0.0
     * @experimental
     */
    status(): Promise<UpdateStatus>;
    /**
     * Looks for a new release now.
     * @since 1.0.0
     * @experimental
     */
    check(signal?: AbortSignal): Promise<UpdateStatus>;
    /**
     * Hears each change of the status. Returns how to stop: pass it to `web.onDispose`.
     * @since 1.0.0
     * @experimental
     */
    subscribe(listener: (status: UpdateStatus) => void): () => void;
    /**
     * Installs the newest release and restarts, for the owner whose live request this is. It refuses a release with a
     * warning, or sessions at work, unless the owner confirmed it.
     * @since 1.0.0
     * @experimental
     */
    apply(
        request: WebRequest,
        options?: { confirmWarning?: boolean; allowBusy?: boolean },
    ): Promise<{ restarting: true; version: string }>;
    /**
     * Installs the newest release with nobody asked, only while the owner has turned on `setting`: one of the calling
     * module's own on/off settings, off by default. It never confirms a warning or interrupts a session. `stillWanted`
     * is asked again when the packages are there: a reason to stop, or undefined.
     * @since 1.0.0
     * @experimental
     */
    applyUnattended(
        web: Web,
        setting: string,
        stillWanted?: () => string | undefined,
    ): Promise<{ restarting: true; version: string }>;
    /**
     * Whether betas count as new releases: the owner's value of `setting`, one of the calling module's own on/off
     * settings. True when that changed it.
     * @since 1.0.0
     * @experimental
     */
    followBetas(web: Web, setting: string): boolean;
}

/**
 * Lancet Guard's verdict on one call. `subject` is what it is about: a command or a path.
 * @since 1.0.0
 * @experimental
 */
export interface GuardVerdict {
    readonly action: "allow" | "block" | "ask";
    readonly subject: string;
    readonly reason: string;
    /**
     * How risky the classifier finds a command, from 0 to 1, when it ran.
     * @since 1.0.0
     * @experimental
     */
    readonly score?: number;
}

/**
 * Lancet Guard, for a module that checks calls (`host.guard`). It cannot be changed, turned off, or answered here.
 * @since 1.0.0
 * @experimental
 */
export interface Guard {
    /**
     * Judges a call before it runs, in the session's own folder. `undefined`: the guard does not apply (it is off, or the
     * tool runs no command and changes no file). A guard that is on but cannot load answers `block`.
     * @since 1.0.0
     * @experimental
     */
    judge(
        call: { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> },
        where: { readonly conversationId: ConversationId },
    ): Promise<GuardVerdict | undefined>;
}

/**
 * A command in the background of a session, as it is now. A copy: changing it changes nothing.
 * @since 1.0.0
 * @experimental
 */
export interface BackgroundJob {
    /**
     * This attempt: its processes and its output.
     * @since 1.0.0
     * @experimental
     */
    readonly id: string;
    /**
     * The job it is an attempt of: a resume makes the next attempt. Left out for one from an old server.
     * @since 1.0.0
     * @experimental
     */
    readonly jobId?: string;
    readonly attempt?: number;
    /**
     * Who started it: `<source>:<taskId>:<callId>`, or without a source for Pi's own background tool.
     * @since 1.0.0
     * @experimental
     */
    readonly key?: string;
    /**
     * The command, with the owner's hidden values hidden.
     * @since 1.0.0
     * @experimental
     */
    readonly command: string;
    readonly cwd: string;
    /**
     * `lost`: it ended, but nothing says how.
     * @since 1.0.0
     * @experimental
     */
    readonly status: "starting" | "running" | "exited" | "stopped" | "lost";
    /**
     * It waits for its turn among the heavy commands of this machine.
     * @since 1.0.0
     * @experimental
     */
    readonly queued?: true;
    /**
     * The id of its process, to show; 0 while it starts.
     * @since 1.0.0
     * @experimental
     */
    readonly pid: number;
    readonly startedAt: number;
    readonly endedAt?: number;
    readonly code?: number;
    /**
     * The exit code of what writes its log, when that failed: its output may stop short.
     * @since 1.0.0
     * @experimental
     */
    readonly logFailed?: number;
    /**
     * Why Pi Pocket stopped it by itself.
     * @since 1.0.0
     * @experimental
     */
    readonly why?: string;
    /**
     * A person stopped it.
     * @since 1.0.0
     * @experimental
     */
    readonly by?: "person";
    /**
     * The ids of processes it left running when it ended.
     * @since 1.0.0
     * @experimental
     */
    readonly left?: readonly number[];
    /**
     * Whether a process of it was seen the last time core looked. Left out when that is not known.
     * @since 1.0.0
     * @experimental
     */
    readonly processAlive?: boolean;
    readonly lastOutputAt?: number;
    /**
     * Whether Pi gets a message when it ends.
     * @since 1.0.0
     * @experimental
     */
    readonly notify: boolean;
    /**
     * The id of the person Pi worked for when it started.
     * @since 1.0.0
     * @experimental
     */
    readonly requestedBy?: string;
}

/**
 * What `host.background.start` starts.
 * @since 1.0.0
 * @experimental
 */
export interface BackgroundStart {
    /**
     * A bash command of up to 16,000 characters. It runs in the session's folder.
     * @since 1.0.0
     * @experimental
     */
    readonly command: string;
    /**
     * A short name for the module's own commands (lowercase letters, digits, and hyphens), such as `antigravity`. It is
     * the start of `BackgroundJob.key`.
     * @since 1.0.0
     * @experimental
     */
    readonly source?: string;
    /**
     * Whether Pi gets a message when it ends. Default: true.
     * @since 1.0.0
     * @experimental
     */
    readonly notify?: boolean;
    /**
     * Stop it after this many minutes with no output; 0: never. Default: the owner's setting.
     * @since 1.0.0
     * @experimental
     */
    readonly quietMinutes?: number;
    /**
     * It loads the machine: it waits for its turn among the heavy commands, where they take turns.
     * @since 1.0.0
     * @experimental
     */
    readonly heavy?: boolean;
    /**
     * It never ends by itself: it is closed when the linked worker that started it is finished.
     * @since 1.0.0
     * @experimental
     */
    readonly server?: boolean;
    /**
     * Refuse the start unless it is for this person. Core decides whom it is for: this only checks it.
     * @since 1.0.0
     * @experimental
     */
    readonly requester?: string;
    /**
     * Resume a job that ended: the attempt that `expectedAttempt` names must be its newest.
     * @since 1.0.0
     * @experimental
     */
    readonly resume?: { readonly jobId: string; readonly expectedAttempt: string };
}

/**
 * What the owner sets for background commands. A quiet limit of 0 is no limit.
 * @since 1.0.0
 * @experimental
 */
export interface BackgroundLimits {
    /**
     * How many run at once in one session, 1 to 50.
     * @since 1.0.0
     * @experimental
     */
    readonly running: number;
    /**
     * How long a bash command of Pi's may print nothing, in milliseconds, up to a day.
     * @since 1.0.0
     * @experimental
     */
    readonly commandQuietMs: number;
    /**
     * The same for a background command, up to a week.
     * @since 1.0.0
     * @experimental
     */
    readonly taskQuietMs: number;
    /**
     * How many heavy ones run at once on this machine, 1 to 16.
     * @since 1.0.0
     * @experimental
     */
    readonly heavy: number;
}

/**
 * Commands in the background of a session (`host.background`). A read does not check who asks: a route checks that with
 * `sessions()` before it reads.
 * @since 1.0.0
 * @experimental
 */
export interface Background {
    /**
     * Whether they run now: a module that is on installs `task`.
     * @since 1.0.0
     * @experimental
     */
    readonly running: boolean;
    /**
     * The durable task that watches them. The module that gives Pi background commands installs it (`tasks` of its
     * extension); two modules cannot both install it. With no such module, no command starts.
     * @since 1.0.0
     * @experimental
     */
    readonly task: AnyTask;
    /**
     * The limits now. A copy.
     * @since 1.0.0
     * @experimental
     */
    readonly limits: BackgroundLimits;
    /**
     * Sets the limits, from the settings of the module that installs `task`. One left out goes back to its default, and
     * one out of range is made to fit.
     * @since 1.0.0
     * @experimental
     */
    setLimits(limits: Partial<BackgroundLimits>): void;
    /**
     * Whether heavy commands take turns on this machine (Linux with `flock`).
     * @since 1.0.0
     * @experimental
     */
    takesTurns(): boolean;
    /**
     * Starts a command for the person Pi works for, who must be able to steer here. While Lancet Guard is on it judges
     * the command: a block throws, and when it asks, an approval that a person gave for this same call counts, or a card
     * asks now. One call starts one command: the same call again, also after a restart, returns the first.
     * @since 1.0.0
     * @experimental
     */
    start(call: ToolCallRef, request: BackgroundStart, context: Context): Promise<BackgroundJob>;
    /**
     * Stops a command as Pi, which gets no message about it. By its id: `undefined` when there is none. By its job and
     * newest attempt: throws when that attempt is not the newest any more.
     * @since 1.0.0
     * @experimental
     */
    stop(call: ToolCallRef, id: string, context: Context): Promise<BackgroundJob | undefined>;
    stop(
        call: ToolCallRef,
        attempt: { readonly jobId: string; readonly expectedAttempt: string },
        context: Context,
    ): Promise<BackgroundJob>;
    /**
     * Stops a command as the person of a route's request, who must see the session and be able to steer. Pi gets a
     * message that it ended.
     * @since 1.0.0
     * @experimental
     */
    stopFor(
        request: WebRequest,
        conversationId: ConversationId,
        id: string,
    ): Promise<BackgroundJob | undefined>;
    /**
     * The commands of a session: those that run first, then the last to end.
     * @since 1.0.0
     * @experimental
     */
    list(conversationId: ConversationId): Promise<BackgroundJob[]>;
    /**
     * The state of the jobs here and in the workers this session leads, as JSON without commands or output, for the
     * person Pi works for. `after` is the last answer's `next`.
     * @since 1.0.0
     * @experimental
     */
    jobs(conversationId: ConversationId, after?: string): Promise<object>;
    /**
     * The heavy commands that have their turn now, the oldest first. A title only when everyone here may see it.
     * @since 1.0.0
     * @experimental
     */
    heavyTurns(conversationId: ConversationId): Promise<{ title?: string; since: number }[]>;
    /**
     * What a command printed since Pi last read it, up to 20,000 characters, and moves Pi's place past it. `pin` keeps
     * the part this call reads (with `api.memo`), so the call run again reads the same.
     * @since 1.0.0
     * @experimental
     */
    read(
        call: ToolCallRef,
        id: string,
        pin?: (range: ByteRange) => Promise<ByteRange>,
    ): Promise<{ item: BackgroundJob; text: string; skipped: number } | undefined>;
    /**
     * The start of a command's output, whole lines up to `bytes` (32,768). It moves nothing.
     * @since 1.0.0
     * @experimental
     */
    head(
        conversationId: ConversationId,
        id: string,
        bytes?: number,
    ): Promise<{ item: BackgroundJob; text: string } | undefined>;
    /**
     * Whole lines from byte `from`, which is 0 or an earlier answer's `to`: for a reader that goes through all of it.
     * `gone` counts the bytes before them that are no longer kept. It moves nothing.
     * @since 1.0.0
     * @experimental
     */
    lines(
        conversationId: ConversationId,
        id: string,
        from: number,
        bytes?: number,
    ): Promise<{ item: BackgroundJob; text: string; to: number; gone: number } | undefined>;
    /**
     * What a command printed from byte `from` on, or the end of its output, up to `chars` (20,000). It moves nothing.
     * @since 1.0.0
     * @experimental
     */
    output(
        conversationId: ConversationId,
        id: string,
        options?: { from?: number; chars?: number },
    ): Promise<
        { item: BackgroundJob; text: string; from: number; to: number; skipped: number } | undefined
    >;
    /**
     * Writes the message to Pi about how the commands of `source` ended, from the end of their output, in place of its
     * raw end. `undefined` keeps that. Returns how to stop; pass it to `web.onDispose`.
     * @since 1.0.0
     * @experimental
     */
    summarizeEnd(
        source: string,
        summarize: (
            tail: string,
            job: BackgroundJob,
            conversationId: ConversationId,
        ) => string | undefined,
    ): () => void;
}

/**
 * A part of a command's output, in bytes from its start.
 * @since 1.0.0
 * @experimental
 */
export type ByteRange = { from: number; to: number };

/**
 * A tool approval or question waiting for a person. Arguments, reasons, fields, and answers are withheld.
 * @since 0.30.0
 * @experimental
 */
export interface PendingApproval {
    /** Stable across a replay of the same guard wait. */
    readonly id: string;
    /** The conversation that waits, including a subagent's. */
    readonly conversationId: ConversationId;
    /** The top-level session it belongs to. */
    readonly session: ConversationId;
    /** Unix time in milliseconds. A guard wait keeps its original time across a restart. */
    readonly createdAt: number;
    /** Unknown tool names are withheld, too. */
    readonly tool: "bash" | "write" | "edit" | "ask" | "tool";
    /** Short fixed text for the action, never copied from arguments or a question. */
    readonly summary: string;
    readonly state: "pending";
}

/**
 * A wait that ended. It does not say who answered or include an answer's values.
 * @since 0.30.0
 * @experimental
 */
export interface ResolvedApproval extends Omit<PendingApproval, "state"> {
    readonly state: "resolved";
    readonly outcome: "allowed" | "denied" | "cancelled" | "superseded";
}

/**
 * The events of `host.pendingApprovals.on`.
 * @since 0.30.0
 * @experimental
 */
export interface ApprovalEvents {
    readonly created: PendingApproval;
    readonly resolved: ResolvedApproval;
}

/**
 * Approval observations for a source session, never a way to answer one. PiP approvals are not exposed.
 * @since 0.30.0
 * @experimental
 */
export interface PendingApprovals {
    /**
     * Pending waits visible to the person Pi works for in `source`, and to everyone who can see that session.
     * Throws for an unknown source, a PiP, or a source with no known requester. The returned values are frozen copies.
     * @since 0.30.0
     * @experimental
     */
    list(source: ConversationId): readonly PendingApproval[];
    /**
     * Listen as the current requester of `source`, with access checked again on delivery. Subscribe before listing,
     * then reconcile by id. Returns how to stop; pass it to `web.onDispose`. Listeners cannot delay an approval.
     * @since 0.30.0
     * @experimental
     */
    on<E extends keyof ApprovalEvents>(
        source: ConversationId,
        event: E,
        listener: (approval: ApprovalEvents[E]) => unknown,
    ): () => void;
}

/**
 * Makes text from other places safe for Pi to read. Tell Pi in the same place that the text is data.
 * @since 0.14.0
 */
export interface SafeText {
    /**
     * The text as one line in quotes that it cannot close, cut to `max` characters, without invisible characters or
     * tags.
     * @since 0.14.0
     */
    quoted(text: string, max?: number): string;
    /**
     * The text with its lines, but with no closing tag left in it: for text between tags of your own.
     * @since 0.14.0
     */
    defang(text: string): string;
}

/**
 * The events of `host.on`, and what each listener gets.
 * @since 0.22.0
 * @experimental
 */
export interface AppEvents {
    /**
     * A session was made: by a person, a fork, a linked start, or a resend.
     * @since 0.22.0
     * @experimental
     */
    "session.created": {
        conversationId: number;
        cwd: string;
        createdBy?: string;
        forkedFrom?: number;
        linkedFrom?: number;
    };
    /**
     * A session got a new title.
     * @since 0.22.0
     * @experimental
     */
    "session.renamed": { conversationId: number; title: string };
    /**
     * A session was archived, or brought back.
     * @since 0.22.0
     * @experimental
     */
    "session.archived": { conversationId: number; archived: boolean };
    /**
     * A lead accepted the finished work of a session that it started. More work can still come there, but seldom does.
     * @since 1.0.0
     * @experimental
     */
    "session.accepted": { conversationId: number };
    /**
     * The owner removed an archived session from the app. Its id is not shown again.
     * @since 0.30.0
     * @experimental
     */
    "session.removed": { conversationId: number };
    /**
     * A person sent Pi a message: its words as stored, attachments left out. `via` names what sent it for them.
     * @since 0.22.0
     * @experimental
     */
    "message.sent": {
        conversationId: number;
        by: string;
        submissionId: string;
        text: string;
        via?: string;
    };
    /**
     * Pi started to work in a conversation, a session's or a subagent's. `session` is its session.
     * @since 0.22.0
     * @experimental
     */
    "run.started": { conversationId: number; session: number };
    /**
     * Pi stopped working in a conversation. `outcome` says how: `done` when the run finished, `failed` when it gave up,
     * or `aborted` when it was stopped. `failure` is why, the same short line the session list shows, and only when
     * `outcome` is `failed`.
     * @since 0.22.0
     * @experimental
     */
    "run.ended": {
        conversationId: number;
        session: number;
        /**
         * How the run stopped: it finished, it gave up, or it was stopped.
         * @since 0.28.0
         * @experimental
         */
        outcome: "done" | "failed" | "aborted";
        /**
         * Why it gave up, only when `outcome` is `failed`.
         * @since 0.28.0
         * @experimental
         */
        failure?: string;
        /**
         * Why a session's run was stopped, only when `outcome` is `aborted` and Pi Pocket knows: a person's Stop, its
         * lead, a spend limit, an Interrupt, lost access, or the stall watch. `who` is the person, `note` the lead's
         * reason, the limit, or how long it made no progress.
         * @since 0.33.0
         * @experimental
         */
        stop?: {
            by: "person" | "lead" | "spend" | "interrupt" | "access" | "deadline";
            who?: string;
            note?: string;
            at: number;
        };
    };
}

/**
 * The name of an event of `host.on`.
 * @since 0.22.0
 * @experimental
 */
export type AppEventName = keyof AppEvents;

/**
 * One setting that a module declares (`web.settings`).
 * @since 0.22.0
 * @experimental
 */
export type SettingField =
    | { name: string; label: string; description?: string; type: "boolean"; default?: boolean }
    | {
          name: string;
          label: string;
          description?: string;
          type: "text";
          default?: string;
          placeholder?: string;
          secret?: boolean;
      }
    | {
          name: string;
          label: string;
          description?: string;
          type: "number";
          default?: number;
          min?: number;
          max?: number;
      }
    | {
          name: string;
          label: string;
          description?: string;
          type: "choice";
          default?: string;
          choices: { value: string; label: string }[];
      };

/**
 * A setting's value.
 * @since 0.22.0
 * @experimental
 */
export type SettingValue = string | number | boolean;

/**
 * A question for the person Pi works for, on a card in the session (`host.ask`).
 * @since 0.22.0
 * @experimental
 */
export interface AskRequest {
    /**
     * The session to ask in.
     * @since 0.22.0
     * @experimental
     */
    readonly conversationId: ConversationId;
    /**
     * Unique while it waits, and the same when the call asks again: `${api.taskId}:${api.callId}`.
     * @since 0.22.0
     * @experimental
     */
    readonly id: string;
    /**
     * The task that asks, so the card shows with its call.
     * @since 0.22.0
     * @experimental
     */
    readonly taskId: TaskId;
    /**
     * The model's tool call id, to show the answer on the call's card.
     * @since 0.22.0
     * @experimental
     */
    readonly callId?: string;
    /**
     * One line: what is asked, such as "Sign in to example.com".
     * @since 0.22.0
     * @experimental
     */
    readonly title: string;
    /**
     * More words, up to 2000 characters.
     * @since 0.22.0
     * @experimental
     */
    readonly text?: string;
    /**
     * Up to 6 fields; none for a question answered with the button alone.
     * @since 0.22.0
     * @experimental
     */
    readonly fields?: readonly AskField[];
    /**
     * The button's words: "Send" by default, "Done" with no fields.
     * @since 0.22.0
     * @experimental
     */
    readonly submit?: string;
}

/**
 * One field of an ask's card.
 * @since 0.22.0
 * @experimental
 */
export interface AskField {
    /**
     * The value's key in the answer: letters, digits, and _, starting with a letter.
     * @since 0.22.0
     * @experimental
     */
    name: string;
    /**
     * What the card says above the field: one line of up to 80 characters, or 300 for a field with `choices`.
     * @since 0.22.0
     * @experimental
     */
    label: string;
    /**
     * A short tag over the field, such as "Database": up to 12 characters.
     * @since 0.27.0
     * @experimental
     */
    header?: string;
    /**
     * 2 to 4 answers to pick, with different labels, shown as buttons: the value is the label chosen. `secret` and
     * `autocomplete` do not apply to such a field; its `placeholder` is for its `other` text.
     * @since 0.27.0
     * @experimental
     */
    choices?: AskChoice[];
    /**
     * With `choices`: one or more can be chosen, and the value is their labels, one per line.
     * @since 0.27.0
     * @experimental
     */
    multiple?: boolean;
    /**
     * With `choices`: the person can type an answer of their own instead, which is then the value.
     * @since 0.27.0
     * @experimental
     */
    other?: boolean;
    /**
     * A hidden input, as for a password.
     * @since 0.22.0
     * @experimental
     */
    secret?: boolean;
    /**
     * What the field shows while empty.
     * @since 0.22.0
     * @experimental
     */
    placeholder?: string;
    /**
     * A hint for the browser and the phone's keyboard, such as `current-password` or `one-time-code`.
     * @since 0.22.0
     * @experimental
     */
    autocomplete?: string;
}

/**
 * An answer to pick on an ask's card (`AskField.choices`).
 * @since 0.27.0
 * @experimental
 */
export interface AskChoice {
    /**
     * One line of up to 60 characters: the field's value when it is chosen.
     * @since 0.27.0
     * @experimental
     */
    label: string;
    /**
     * One line of up to 160 characters, under the label.
     * @since 0.27.0
     * @experimental
     */
    description?: string;
}

/**
 * What the person did with an ask: answered, with what they typed in each field, or declined.
 * @since 0.22.0
 * @experimental
 */
export type AskAnswer =
    | {
          readonly answered: true;
          readonly by: string;
          readonly values: Readonly<Record<string, string>>;
      }
    | { readonly answered: false; readonly by: string };

/**
 * A value core hides (`host.hide`).
 * @since 0.22.0
 * @experimental
 */
export interface HiddenValue {
    /**
     * The text to hide: 4 to 4096 characters.
     * @since 0.22.0
     * @experimental
     */
    value: string;
    /**
     * What shows in its place, as `[label]`: letters, digits, spaces, and _ . : -.
     * @since 0.22.0
     * @experimental
     */
    label: string;
    /**
     * Only in this session; absent: in every session.
     * @since 0.22.0
     * @experimental
     */
    conversationId?: number;
}

/**
 * A command about to run, as a `host.commandEnv` provider gets it.
 * @since 0.22.0
 * @experimental
 */
export interface CommandRun {
    /**
     * The session it runs in.
     * @since 0.22.0
     * @experimental
     */
    readonly conversationId: number;
    /**
     * The command as the shell gets it, or a program and its arguments.
     * @since 0.22.0
     * @experimental
     */
    readonly command: string | readonly string[];
    /**
     * The folder it runs in.
     * @since 0.22.0
     * @experimental
     */
    readonly cwd: string;
}

/**
 * Gives the environment variables to add to one command, or nothing.
 * @since 0.22.0
 * @experimental
 */
export type CommandEnvProvider = (
    run: CommandRun,
) => Record<string, string> | undefined | Promise<Record<string, string> | undefined>;

/**
 * One person's message, as a `host.annotateTurns` annotator gets it before Pi answers.
 * @since 0.30.0
 * @experimental
 */
export interface Turn {
    /**
     * The session.
     * @since 0.30.0
     * @experimental
     */
    readonly conversationId: number;
    /**
     * The id of the person whose message it is.
     * @since 0.30.0
     * @experimental
     */
    readonly by: string;
    /**
     * What sent it for them (PiP, a linked session, a webhook), when it is not their own typing.
     * @since 0.30.0
     * @experimental
     */
    readonly via?: string;
    /**
     * Their words as stored: hidden values hidden, attachments left out.
     * @since 0.30.0
     * @experimental
     */
    readonly text: string;
    /**
     * When the message came, in milliseconds since 1970.
     * @since 0.30.0
     * @experimental
     */
    readonly at: number;
    /**
     * The newest time of a message, an answer, or a tool result among the session's last 32 entries, also from before a reset. Undefined when there is none.
     * @since 0.30.0
     * @experimental
     */
    readonly previousActivityAt?: number;
    /**
     * Aborts when the time for annotators ends (2 seconds).
     * @since 0.30.0
     * @experimental
     */
    readonly signal: AbortSignal;
}

/**
 * Gives the text of a note for one turn, or nothing. At most 4,000 characters.
 * @since 0.30.0
 * @experimental
 */
export type TurnAnnotator = (turn: Turn) => string | undefined | Promise<string | undefined>;

/**
 * What an extension points at on a page: a ref from the snapshot, a CSS selector, a visible label, or a point.
 * @since 0.22.0
 * @experimental
 */
export interface BrowserTarget {
    /**
     * A ref from the last snapshot, such as `e12`.
     * @since 0.22.0
     * @experimental
     */
    readonly ref?: string;
    /**
     * A CSS selector.
     * @since 0.22.0
     * @experimental
     */
    readonly selector?: string;
    /**
     * The element's visible text or label.
     * @since 0.22.0
     * @experimental
     */
    readonly label?: string;
    /**
     * A point in CSS pixels of the viewport, with `y`.
     * @since 0.22.0
     * @experimental
     */
    readonly x?: number;
    /**
     * A point in CSS pixels of the viewport, with `x`.
     * @since 0.22.0
     * @experimental
     */
    readonly y?: number;
}

/**
 * One control of a page's snapshot, as data. A password field's value is `••••` when it holds one.
 * @since 0.22.0
 * @experimental
 */
export interface BrowserControl {
    /**
     * Its ref, until the next snapshot.
     * @since 0.22.0
     * @experimental
     */
    ref: string;
    /**
     * Its role: `button`, `link`, `textbox`, `checkbox`, …, or `clickable`.
     * @since 0.22.0
     * @experimental
     */
    role: string;
    /**
     * Its accessible name.
     * @since 0.22.0
     * @experimental
     */
    name: string;
    /**
     * An input's type (`text`, `password`, `email`, …), `textarea`, `select`, or the element's tag.
     * @since 0.22.0
     * @experimental
     */
    kind: string;
    /**
     * Whether it is disabled.
     * @since 0.22.0
     * @experimental
     */
    disabled: boolean;
    /**
     * Whether it is in the viewport now.
     * @since 0.22.0
     * @experimental
     */
    inView: boolean;
    /**
     * A field's or a select's value.
     * @since 0.22.0
     * @experimental
     */
    value?: string;
    /**
     * A field's placeholder.
     * @since 0.22.0
     * @experimental
     */
    placeholder?: string;
    /**
     * A checkbox's or radio button's state.
     * @since 0.22.0
     * @experimental
     */
    checked?: boolean;
    /**
     * A select's options, up to 50.
     * @since 0.22.0
     * @experimental
     */
    options?: string[];
    /**
     * A link's address.
     * @since 0.22.0
     * @experimental
     */
    href?: string;
}

/**
 * A session's browser page, as extensions use it (`host.browser`).
 * @since 0.22.0
 * @experimental
 */
export interface BrowserPageHandle {
    /**
     * The page's address now.
     * @since 0.22.0
     * @experimental
     */
    readonly url: string;
    /**
     * The page's title now.
     * @since 0.22.0
     * @experimental
     */
    readonly title: string;
    /**
     * The page as Pi reads it, with refs such as `[e12]`, and its controls as data. Refs last until the next snapshot.
     * @since 0.22.0
     * @experimental
     */
    snapshot(): Promise<{
        text: string;
        controls: BrowserControl[];
        truncated: boolean;
        /**
         * Where the page is scrolled, in CSS pixels: `y` is the top of the viewport, `viewport` its height, and `height` the page's.
         * @since 0.27.0
         * @experimental
         */
        scroll: { y: number; viewport: number; height: number };
    }>;
    /**
     * What a target is: its description, its kind, and whether it is a field or a password field.
     * @since 0.22.0
     * @experimental
     */
    inspect(
        target: BrowserTarget,
    ): Promise<{ label: string; kind: string; editable: boolean; password: boolean }>;
    /**
     * Opens an http(s) address, host:port, or a file path.
     * @since 0.22.0
     * @experimental
     */
    navigate(url: string): Promise<void>;
    /**
     * Clicks a target.
     * @since 0.22.0
     * @experimental
     */
    click(target: BrowserTarget): Promise<{ label: string; navigated: boolean }>;
    /**
     * Types into a target as Pi types.
     * @since 0.22.0
     * @experimental
     */
    type(target: BrowserTarget, text: string, options?: { submit?: boolean }): Promise<string>;
    /**
     * Puts a person's value into a field, such as a password: the value is not in what comes back.
     * @since 0.22.0
     * @experimental
     */
    fill(target: BrowserTarget, value: string): Promise<string>;
    /**
     * Picks an option of a select element by its value or text.
     * @since 0.22.0
     * @experimental
     */
    select(target: BrowserTarget, value: string): Promise<string>;
    /**
     * Presses a key or a combination, such as `Enter`.
     * @since 0.22.0
     * @experimental
     */
    press(key: string): Promise<void>;
    /**
     * Scrolls a target into view, or the page by `dy` pixels.
     * @since 0.22.0
     * @experimental
     */
    scroll(target?: BrowserTarget, dy?: number): Promise<string>;
    /**
     * Waits until text or a selector shows: true when it did in time.
     * @since 0.22.0
     * @experimental
     */
    waitFor(options: { text?: string; selector?: string; timeoutMs?: number }): Promise<boolean>;
}

/**
 * The size of a browser page in CSS pixels. `mobile`: it acts as a phone or tablet.
 * @since 1.0.0
 * @experimental
 */
export interface BrowserViewport {
    readonly width: number;
    readonly height: number;
    readonly scale: number;
    readonly mobile: boolean;
}

/**
 * A line of a page's console. The level `nav` marks where the page went to another address, and `dialog` a dialog.
 * @since 1.0.0
 * @experimental
 */
export interface BrowserLogEntry {
    readonly seq: number;
    readonly at: number;
    readonly level: string;
    readonly text: string;
    readonly source?: string;
}

/**
 * A session's browser page for one tool call (`host.browserForCall`). Each action stops waiting when the call is stopped.
 * @since 1.0.0
 * @experimental
 */
export interface BrowserCallPage {
    readonly url: string;
    readonly title: string;
    readonly viewport: BrowserViewport;
    /**
     * Opens an address: http(s), `host:port`, or a file path, from the session's folder. An address that it does not open
     * throws; a page that does not load answers with its `error`. `slow`: it still loads.
     * @since 1.0.0
     * @experimental
     */
    navigate(
        url: string,
        options?: { timeoutMs?: number },
    ): Promise<{ url: string; error?: string; status?: number; slow?: boolean }>;
    /**
     * Back (-1) or forward (1): false when there is no such page.
     * @since 1.0.0
     * @experimental
     */
    go(by: -1 | 1): Promise<boolean>;
    reload(): Promise<void>;
    /**
     * `mobile`, `tablet`, `desktop`, or `WIDTHxHEIGHT`. Returns the size it has now.
     * @since 1.0.0
     * @experimental
     */
    setViewport(size: string): Promise<BrowserViewport>;
    snapshot(): ReturnType<BrowserPageHandle["snapshot"]>;
    /**
     * A JPEG (base64) of the viewport, or of the whole page. `width` and `height` are CSS pixels; the image has `scale`
     * image pixels for each.
     * @since 1.0.0
     * @experimental
     */
    screenshot(options?: { fullPage?: boolean }): Promise<{
        data: string;
        mimeType: "image/jpeg";
        width: number;
        height: number;
        scale: number;
    }>;
    /**
     * `covered`: something else was on top of the target, and got the click.
     * @since 1.0.0
     * @experimental
     */
    click(target: BrowserTarget): Promise<{ label: string; covered?: string; navigated: boolean }>;
    hover(target: BrowserTarget): Promise<string>;
    /**
     * Types into a target, or into what has the focus.
     * @since 1.0.0
     * @experimental
     */
    type(
        target: BrowserTarget | undefined,
        text: string,
        options?: { append?: boolean; submit?: boolean },
    ): Promise<string>;
    press(key: string): Promise<void>;
    select(target: BrowserTarget, value: string): Promise<string>;
    scroll(target?: BrowserTarget, dy?: number): Promise<string>;
    /**
     * Waits for text or a selector, or with neither for `timeoutMs`.
     * @since 1.0.0
     * @experimental
     */
    waitFor(options: { text?: string; selector?: string; timeoutMs?: number }): Promise<boolean>;
    /**
     * Runs JavaScript in the page and returns its value as text.
     * @since 1.0.0
     * @experimental
     */
    evaluate(script: string, options?: { timeoutMs?: number }): Promise<string>;
    /**
     * The console's lines, or those after the `seq` that `consoleSeq` gave.
     * @since 1.0.0
     * @experimental
     */
    console(after?: number): readonly BrowserLogEntry[];
    readonly consoleSeq: number;
    clearConsole(): void;
}

/**
 * What `host.fetchPublic` takes besides the address: a part of `fetch`'s own init, and its limits.
 * @since 0.20.0
 * @experimental
 */
export interface PublicFetchInit {
    /** `GET` by default. */
    method?: string;
    headers?: Record<string, string> | [string, string][] | Headers;
    /** Kept as it is, so a 307 or 308 redirect can send it again. */
    body?: string | Uint8Array;
    signal?: AbortSignal;
    /** `"follow"` (default) checks each address it goes to; `"manual"` gives the redirect; `"error"` throws on one. */
    redirect?: "follow" | "manual" | "error";
    /** Redirects to follow at most: 5 by default, 20 at most. */
    maxRedirects?: number;
    /** The body's size at most, decoded, in bytes: 10 MiB by default. A larger body errors when it is read. */
    maxBytes?: number;
    /** The whole request at most, body included, in milliseconds: 30 s by default. */
    timeoutMs?: number;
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
 * Outside data delivered to sessions. An error's `status` says why it did not go: 400 a delivery that cannot be right,
 * 410 the session is gone or its person cannot see it, 503 PiP is off, 429 the bucket's limit, 409 the session does not
 * take messages now (try again later).
 * @since 0.29.0
 * @experimental
 */
export interface InboxApi {
    /**
     * Delivers to `target`. `sent: false`: its key delivered it before.
     * @since 0.29.0
     * @experimental
     */
    deliver(target: ConversationId, delivery: InboxDelivery): Promise<{ sent: boolean }>;
}

/**
 * Sessions that a session starts and sends messages to. Each call acts as the person that Pi works for in `source`,
 * with that person's checks. A call again with the same `key` acts once, and returns what the first call returned.
 * @since 0.14.0
 * @experimental
 */
export interface LinkedSessions extends LinkedSupervision {
    /**
     * Starts a session linked to `source`, in `cwd` or the source's folder, and sends it `message` as its first
     * message. `model` is `provider/modelId`; `thinking` is any level (since 0.25.0; before, no higher than the source's). `cwd` is since 0.19.0:
     * an older Pi Pocket ignores it, and starts the session in the source's folder. A blank `cwd` counts as none; a
     * relative one resolves against the server process's folder, not the source's. `answers` (since 0.29.0) says
     * whether its final answer comes back to the source by itself: false when the source turned its answers off with
     * `reports`. An older Pi Pocket does not return it. With `worktree` (since 0.33.0), it works in a git worktree of
     * its own made from that folder, and `worktree` in the result names it; a folder outside a git repository, a
     * remote workspace, or a sandbox is refused. `signal` (since 0.37.0) stops the making of that worktree, and what was
     * made of it goes; an older Pi Pocket ignores it.
     * @since 0.14.0
     * @experimental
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
     * Sends `message` to the linked session at the address `to`: at its next pause (since 0.28.0; before, only with
     * `steer: true`), or with `steer: false` after its run. `answers` (since 0.28.0) says whether its final answer comes
     * back to the source by itself, which it does when the source started it; otherwise the message asks it to reply
     * when an answer is needed. An older Pi Pocket does not return it. `busy` says whether it was at work, and
     * `queued` how many messages wait in its queue before this one (since 0.33.0).
     * @since 0.14.0
     * @experimental
     */
    send(
        source: ConversationId,
        request: { to: string; message: string; steer?: boolean; interrupt?: boolean },
        key: string,
    ): Promise<{ answers?: boolean; busy?: boolean; queued?: number }>;
    /**
     * Stops the run of the linked session at the address `to`. Since 0.33.0 only the session that started it may, with
     * no turn, plan mode off, or room under a spend limit needed; the messages that agents queued there are withdrawn
     * (`withdrawn`), a person's own are held, and its background jobs stop too (`jobs`) unless `keepJobs`; no run-end
     * report follows. `busy` says whether it was working. Before 0.33.0 any team member could stop it, with the checks
     * of `send`, and agents' messages were held.
     * @since 0.28.0
     * @experimental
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
     * Archives the linked session at the address `to`, or brings it back when `archived` is false. `archived` says
     * whether it is archived now. `repeating` is how many of its repeating schedules keep running. Since 0.33.0 only
     * the session that started it may. Since 0.37.0 an archive also releases the worktree of a worker, as `accept` does;
     * `delayHours` then says after how many hours it goes.
     * @since 0.28.0
     * @experimental
     */
    archive(
        source: ConversationId,
        request: { to: string; archived?: boolean },
        key: string,
    ): Promise<{ archived: boolean; repeating: number; delayHours?: number }>;
    /**
     * Explicitly accepts an eligible direct worktree worker's result, and removes its worktree and archives it after
     * the owner's delay, or once nothing uses it. Uncommitted work is saved under
     * `refs/pocket/saved/` first. Only the session that started it may call it, and new work cancels the release.
     * @since 0.36.0
     * @experimental
     */
    accept?(
        source: ConversationId,
        request: { to: string },
        key: string,
    ): Promise<{ accepted: boolean; scheduled: boolean; delayHours?: number }>;
    /**
     * Sets whether `source`, as a lead, takes the final answers of the sessions it started when their runs end.
     * `take: false` turns them off for every one: old, new, archived. Then `send` from `source` returns
     * `answers: false`, and its message asks the target to send the answer. `take: true` turns them back on, the
     * default. `take` says the state now. It needs the same access as `archive`, on `source` itself. A repeat with
     * the same `key` changes nothing again. A `take` that is not a boolean throws a `TypeError`. An older Pi Pocket
     * has no `reports`: check for it.
     * @since 0.29.0
     * @experimental
     */
    reports(
        source: ConversationId,
        request: { take: boolean },
        key: string,
    ): Promise<{ take: boolean }>;
    /**
     * The sessions linked to `source`, at any distance, that the person Pi works for there can see.
     * @since 0.14.0
     * @experimental
     */
    list(source: ConversationId): Promise<LinkedSession[]>;
}

/**
 * Ordinary sessions an extension starts. Each call acts as the person Pi works for in `source`, with that person's
 * checks. A call again with the same `key` returns the session the first call made, and sends its message once.
 * @since 0.28.0
 * @experimental
 */
export interface Sessions {
    /**
     * Starts an ordinary session, like New session, in `cwd` or the server's default folder. `model` is
     * `provider/modelId`. `thinking` is any level, lowered to one the model has. With `message`, that text is
     * the session's first message, sent once for this `key`, as the person wrote it.
     * @since 0.28.0
     * @experimental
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
 * Compaction of a session's context that an extension asks for. Each call acts as the person Pi works for in
 * `source`, with the checks of that person's own compaction. One compaction runs at a time in a session. A call again
 * with the same `key` returns what the first call returned, and starts nothing.
 * @since 0.33.0
 * @experimental
 */
export interface Compaction {
    /**
     * Starts compacting the context of `source`, with `instructions` for the summary. `reason` (default `"manual"`)
     * is what the compaction's entry and status record: `"threshold"` for a compaction that a policy starts.
     * `"running"`: a compaction ran there already, and `taskId` is its task; nothing new starts. Wait for the task to
     * know how it ended.
     * @since 0.33.0
     * @experimental
     */
    start(
        source: ConversationId,
        request: { instructions?: string; reason?: "manual" | "threshold" },
        key: string,
    ): Promise<{ status: "started" | "running"; taskId: TaskId<CompactionResult> }>;
}

/**
 * A linked session, as `list` gives it to the session that asks.
 * @since 0.14.0
 * @experimental
 */
export interface LinkedSession {
    /**
     * The asking session's address for it. It is never the session's id.
     * @since 0.14.0
     * @experimental
     */
    address: string;
    /**
     * Its title: only when everyone who sees the asking session also sees this one.
     * @since 0.14.0
     * @experimental
     */
    title?: string;
    /**
     * Its folder, with the same condition as `title`.
     * @since 0.14.0
     * @experimental
     */
    cwd?: string;
    /**
     * Whether Pi works in it now, with the same condition as `title`.
     * @since 0.14.0
     * @experimental
     */
    busy?: boolean;
    /**
     * Whether it is archived, with the same condition as `title`.
     * @since 0.14.0
     * @experimental
     */
    archived?: boolean;
    /**
     * Why its last run failed, the same short line the session list shows, only while that failure stands and with the
     * same condition as `title`. A later run clears it.
     * @since 0.28.0
     * @experimental
     */
    failed?: string;
    /**
     * Why its last run was stopped, while it is idle after it, when Pi Pocket knows; with the same condition as
     * `title`, as are the fields below.
     * @since 0.33.0
     * @experimental
     */
    stopped?: NonNullable<AppEvents["run.ended"]["stop"]>;
    /**
     * It waits for a person: an approval or a question.
     * @since 0.33.0
     * @experimental
     */
    waiting?: true;
    /**
     * How many messages wait in its queue.
     * @since 0.33.0
     * @experimental
     */
    queued?: number;
    /**
     * How many background jobs run there now.
     * @since 0.33.0
     * @experimental
     */
    jobs?: number;
    /** Commands of jobs still running, for the direct lead only. @experimental @since 1.0.0 */
    left?: string[];
    /**
     * While it works: when its run started.
     * @since 0.33.0
     * @experimental
     */
    since?: number;
    /**
     * While it works: what it waits on now, in words ("its bash call", "its model").
     * @since 0.33.0
     * @experimental
     */
    doing?: string;
    /**
     * Worktree lifecycle state for a worktree worker (`active`, `accepted`, `releasing`, or `released`), with the
     * same audience condition as `title`. `history` is true only for an authorized direct lead of a released
     * lead-accepted worker whose bounded history can be read. Since 0.37.0, `accepted` also means archived by the
     * lead, `stays` says why such a worktree is still there after its time, and `saved` names the refs of
     * uncommitted work that was saved before the worktree went.
     * @since 0.36.0
     * @experimental
     */
    worktree?: {
        branch: string;
        state: "active" | "accepted" | "releasing" | "released";
        stays?: string;
        saved?: string[];
        history?: true;
    };
}

/**
 * A human-facing linked session that the authenticated person can see.
 * @since 0.16.0
 */
export interface HumanLinkedSession extends Omit<LinkedSession, "failed"> {
    /**
     * Its id, for pocket.openConversation. Other metadata keeps LinkedSession's audience rules.
     * @since 0.16.0
     */
    conversationId: ConversationId;
}

/**
 * Linked sessions bound to the authenticated person and source of one route request.
 * @since 0.16.0
 */
export interface HumanLinkedSessions {
    /**
     * Starts once for this key, as the clicking person. Optional `cwd` (since 0.19.0) selects an existing folder: blank
     * counts as none, and a relative one resolves against the server process's folder.
     * Explicit thinking must be a level the model supports; since 0.25.0 it can be above the source's.
     * @since 0.16.0
     */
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
    /**
     * Visible linked sessions, with ids for human navigation. Valid only during this request.
     * @since 0.16.0
     */
    list(): Promise<HumanLinkedSession[]>;
}

// ─── web: the module's part of the app ───────────────────────────────────────

/**
 * Who can use a route or a browser module: the owner alone, people who can steer every session, or people who can see
 * every session. People invited to one session never can.
 * @since 0.14.0
 */
export type WebAccess = "owner" | "steer" | "view";

/**
 * The HTTP methods of routes.
 * @since 0.14.0
 */
export type WebMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * A request to a route, as its handler gets it.
 * @since 0.14.0
 */
export interface WebRequest {
    /**
     * Creates a session from an owner-only route.
     * @since 0.28.0
     * @experimental
     */
    createSession(request: {
        cwd: string;
        title?: string;
        place?: string;
    }): Promise<{ id: number }>;
    /**
     * Archives or unarchives a session from an owner-only route.
     * @since 0.31.0
     * @experimental
     */
    archiveSession?(id: number, archived?: boolean): Promise<void>;
    /**
     * Returns the owner's default working directory and favorite project folders.
     * @since 0.31.0
     * @experimental
     */
    folders?(): Promise<{ defaultCwd: string; favorites: string[] }>;
    /**
     * The request's method.
     * @since 0.14.0
     */
    readonly method: WebMethod;
    /**
     * The values of the path's `:name` parts, by name.
     * @since 0.14.0
     */
    readonly params: Readonly<Record<string, string>>;
    /**
     * The query string.
     * @since 0.14.0
     */
    readonly query: URLSearchParams;
    /**
     * The JSON object that the browser sent. It is empty for GET and DELETE.
     * @since 0.14.0
     */
    readonly body: Readonly<Record<string, unknown>>;
    /**
     * The person who sent the request.
     * @since 0.14.0
     */
    readonly user: Person;
    /**
     * Aborts when the browser stops waiting for the answer.
     * @since 0.14.0
     */
    readonly signal: AbortSignal;
    /**
     * Fresh committed document reads; use this request's context.
     * @since 0.16.0
     */
    readonly snapshot: DocumentReader["snapshot"];
    /**
     * Request-scoped context, cancelled on disconnect or handler return.
     * @since 0.16.0
     */
    readonly context: Context;
    /**
     * Changes the module's documents atomically. Refused for viewers and after this request ends.
     * @since 0.16.0
     */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
    /**
     * The sessions that the person who asked can see now, as their session list shows them, archived ones too.
     * @since 0.20.0
     * @experimental
     */
    sessions(): readonly WebSession[];
}

/**
 * A session in a person's session list, as `WebRequest.sessions` gives it.
 * @since 0.20.0
 * @experimental
 */
export interface WebSession {
    /**
     * The session's id, a number as in its address (`/s/12`).
     * @since 0.20.0
     * @experimental
     */
    readonly id: number;
    /**
     * Its title.
     * @since 0.20.0
     * @experimental
     */
    readonly title: string;
    /**
     * Its folder.
     * @since 0.20.0
     * @experimental
     */
    readonly cwd: string;
    /**
     * Whether it is archived.
     * @since 0.20.0
     * @experimental
     */
    readonly archived: boolean;
    /**
     * When it last moved up the list, in milliseconds since 1970.
     * @since 0.20.0
     * @experimental
     */
    readonly updatedAt: number;
}

/**
 * Committed usage counters, not estimates of the next request.
 * @since 0.28.0
 * @experimental
 */
export interface UsageTotals {
    /** Stored assistant responses; excludes requests with no response entry. */
    readonly requests: number;
    /** Uncached input tokens reported by providers. */
    readonly input: number;
    /** Input tokens read from a prompt cache. */
    readonly cacheRead: number;
    /** Input tokens written to a prompt cache. */
    readonly cacheWrite: number;
    /** Output tokens, including reasoning when the provider includes it. */
    readonly output: number;
    /** Reported reasoning tokens; absent when none were reported. Do not add to output. */
    readonly reasoning?: number;
    /** Estimated cost in US dollars, as core records it. */
    readonly cost: number;
    /** Input + cacheRead + cacheWrite of the newest stored assistant response. */
    readonly lastPrompt: number;
}

/**
 * Own usage and sums for visible conversations started from the source, at any depth.
 * @since 0.28.0
 * @experimental
 */
export interface ConversationUsage {
    readonly own: UsageTotals;
    /** Excludes the source. lastPrompt sums each child's lastPrompt; count includes unused children. */
    readonly children: UsageTotals & { readonly count: number };
}

/**
 * A request whose named path parameter resolved to an authorized conversation.
 * @since 0.16.0
 */
export interface ConversationWebRequest extends WebRequest {
    /**
     * Authoritative source settings for this request; omitted model means none is selected.
     * @since 0.16.0
     */
    readonly conversation: {
        readonly id: ConversationId;
        readonly title: string;
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly thinkingLevel: ModelThinkingLevel;
    };
    /**
     * Starts and lists linked sessions as the authenticated person, never the source's last requester.
     * @since 0.16.0
     */
    readonly linkedSessions: HumanLinkedSessions;
    /**
     * Read committed usage for the bound source (or a visible conversation id) and its visible descendants.
     * Ends with this request. No text, entries, or session ids are returned.
     * @since 0.28.0
     * @experimental
     */
    conversationUsage(conversationId?: ConversationId): Promise<ConversationUsage>;
}

/**
 * Answers a route's requests. The value it returns goes back as JSON (`undefined` as `{}`).
 * Since 0.32.0 (experimental), a handler can also return a Web `Response` to stream binary or chunked data; only
 * `content-type`, `content-disposition`, `cache-control`, and `x-*` headers are forwarded and `3xx` statuses are
 * refused with a `500`.
 * @since 0.14.0
 */
export type WebHandler = (request: WebRequest) => unknown;

/**
 * What a module asks for when it makes a public link (`web.links.create`).
 * @since 0.22.0
 * @experimental
 */
export interface PublicLinkRequest {
    /**
     * How long the link stays open, in hours: more than 0, and 720 (30 days) at most.
     * @since 0.22.0
     * @experimental
     */
    hours: number;
    /**
     * How many answered posts it takes before it closes. Without it, any number until its time.
     * @since 0.22.0
     * @experimental
     */
    uses?: number;
    /**
     * Who it is for: a person's id, such as a route's `user.id`.
     * @since 0.22.0
     * @experimental
     */
    by?: string;
    /**
     * The session it is about.
     * @since 0.22.0
     * @experimental
     */
    conversation?: number;
    /**
     * A small JSON value of the module's own, up to 4 KB, given back with the link.
     * @since 0.22.0
     * @experimental
     */
    data?: unknown;
}

/**
 * A public link, as its module sees it.
 * @since 0.22.0
 * @experimental
 */
export interface PublicLinkInfo {
    /**
     * The link's token: 32 hex characters, the whole of its access.
     * @since 0.22.0
     * @experimental
     */
    readonly token: string;
    /**
     * Its address on this server: `/l/<token>`.
     * @since 0.22.0
     * @experimental
     */
    readonly path: string;
    /**
     * Its whole address on the server's public one (a tunnel's), or null when the server has none.
     * @since 0.22.0
     * @experimental
     */
    readonly url: string | null;
    /**
     * When it was made, in milliseconds since 1970.
     * @since 0.22.0
     * @experimental
     */
    readonly createdAt: number;
    /**
     * When it closes, in milliseconds since 1970.
     * @since 0.22.0
     * @experimental
     */
    readonly expiresAt: number;
    /**
     * How many answers it takes still, or null for any number.
     * @since 0.22.0
     * @experimental
     */
    readonly uses: number | null;
    /**
     * Who it is for, as the module said, or null.
     * @since 0.22.0
     * @experimental
     */
    readonly by: string | null;
    /**
     * The session it is about, as the module said, or null.
     * @since 0.22.0
     * @experimental
     */
    readonly conversation: number | null;
    /**
     * The module's own value, or null.
     * @since 0.22.0
     * @experimental
     */
    readonly data: unknown;
}

/**
 * A module's public links: pages at `/l/<token>` for anyone with the address, which `web.publicPage` draws.
 * @since 0.22.0
 * @experimental
 */
export interface PublicLinks {
    /**
     * Makes a link. It always closes: at its time, after its uses, or when the module ends it.
     * @since 0.22.0
     * @experimental
     */
    create(link: PublicLinkRequest): Promise<PublicLinkInfo>;
    /**
     * One of this module's open links, or undefined.
     * @since 0.22.0
     * @experimental
     */
    get(token: string): Promise<PublicLinkInfo | undefined>;
    /**
     * This module's open links, newest first.
     * @since 0.22.0
     * @experimental
     */
    list(): Promise<PublicLinkInfo[]>;
    /**
     * Ends one of this module's links at once. It gives whether there was one to end.
     * @since 0.22.0
     * @experimental
     */
    end(token: string): Promise<boolean>;
}

/**
 * A request to a public link's page, from anyone with its address. There is no person and no sign-in.
 * @since 0.22.0
 * @experimental
 */
export interface PublicPageRequest {
    /**
     * `GET` shows the page; `POST` is a form on it, sent back to the same address.
     * @since 0.22.0
     * @experimental
     */
    readonly method: "GET" | "POST";
    /**
     * The link that the address names. It is still open.
     * @since 0.22.0
     * @experimental
     */
    readonly link: PublicLinkInfo;
    /**
     * The query string.
     * @since 0.22.0
     * @experimental
     */
    readonly query: URLSearchParams;
    /**
     * The fields of a posted form. Empty for `GET`.
     * @since 0.22.0
     * @experimental
     */
    readonly form: Readonly<Record<string, string>>;
    /**
     * Aborted when the browser stops waiting.
     * @since 0.22.0
     * @experimental
     */
    readonly signal: AbortSignal;
    /**
     * The context for document reads and writes. It ends when the handler returns.
     * @since 0.22.0
     * @experimental
     */
    readonly context: Context;
    /**
     * Reads committed documents.
     * @since 0.22.0
     * @experimental
     */
    readonly snapshot: DocumentReader["snapshot"];
    /**
     * Changes the module's own documents. Refused after the handler returns.
     * @since 0.22.0
     * @experimental
     */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/**
 * A public page's answer: its HTML, or its HTML with a status (200 when not given).
 * @since 0.22.0
 * @experimental
 */
export type PublicPageAnswer = string | { html: string; status?: number };

/**
 * Draws a module's public pages.
 * @since 0.22.0
 * @experimental
 */
export type PublicPageHandler = (
    request: PublicPageRequest,
) => PublicPageAnswer | Promise<PublicPageAnswer>;

/**
 * How a module's own input shows in the transcript, while the module is on. Nothing here is stored. The model still
 * reads the message in full.
 * @since 0.28.0
 * @experimental
 */
export interface PresentEntry {
    /**
     * The stored kind, `x.<module>.<name>`.
     * @since 0.28.0
     * @experimental
     */
    kind: string;
    /**
     * The one line the transcript shows.
     * @since 0.28.0
     * @experimental
     */
    label: string;
    /**
     * Matches the start of a user message only when nobody wrote that message.
     * @since 0.28.0
     * @experimental
     */
    userPrefix?: string;
}

/**
 * A scalar, optional scalar, string choice, or row id in a named collection in this module and scope.
 * @since 1.0.0
 * @experimental
 */
export type RecordField =
    | "string"
    | "number"
    | "boolean"
    | { readonly type: "string" | "number" | "boolean"; readonly optional: true }
    | { readonly enum: readonly string[]; readonly optional?: true }
    | { readonly ref: string; readonly optional?: true };

/**
 * One declarative change to a managed collection. The complete next schema supplies the target types.
 * @since 1.0.0
 * @experimental
 */
export type RecordOp =
    | { readonly add: string; readonly default?: string | number | boolean }
    | { readonly rename: string; readonly to: string }
    | { readonly drop: string }
    | { readonly convert: string; readonly fallback?: number | boolean }
    | {
          readonly split: string;
          readonly to: readonly string[];
          readonly separator: string;
          readonly fallback?: string;
      }
    | { readonly join: readonly string[]; readonly to: string; readonly separator: string };

/**
 * One complete, closed schema in the history of a drop-in's records. After v1, supply migrate
 * defaults or (for managed collections) ops. Only additions and renames permit projection. Up to 32 fields and 32
 * versions; 48 of each while the depth feature `recordsV2` is on (the default, experimental).
 * @since 1.0.0
 * @experimental
 */
export interface RecordVersion {
    readonly version: number;
    readonly fields: Readonly<Record<string, RecordField>>;
    readonly migrate?: Readonly<Record<string, string | boolean | number>>;
    readonly ops?: readonly RecordOp[];
    /** The complete set of secondary indexes for this version. Each ends implicitly in the row id. */
    readonly indexes?: Readonly<Record<string, readonly string[]>>;
    /** Raise the storage and recovery budgets from this version onwards. */
    readonly large?: true;
    /** Require an explicit owner rewrite of existing rows instead of defaults or ops. */
    readonly rewrite?: true;
    readonly earlier?: "project" | "refuse";
}

/**
 * Named managed collection. Tool names and service access are explicit, additional limits, not authority.
 * @since 1.0.0
 * @experimental
 */
export interface RecordOptions {
    readonly versions: readonly RecordVersion[];
    /** Infer the read, write and query fields from the last literal schema in versions. */
    readonly typed?: true;
    readonly scope?: "conversation" | "app";
    readonly grants?: boolean;
    readonly services?: "read" | Readonly<Record<string, "read" | "edit">>;
    readonly tools?: Readonly<Record<string, "read" | "edit">>;
}

/**
 * An eligible full account that can receive a row grant on a protected collection.
 * @since 1.0.0
 * @experimental
 */
export interface RecordRecipient {
    readonly id: string;
    readonly name: string;
}

type RecordValues = Record<string, string | boolean | number>;
type RecordValue<D> = D extends { readonly type: infer T }
    ? RecordValue<T>
    : D extends { readonly enum: readonly (infer E)[] }
      ? E
      : D extends "number"
        ? number
        : D extends "boolean"
          ? boolean
          : string;

/**
 * Fields of the last literal schema of a typed collection. A dynamic history retains the general record type.
 * @since 1.0.0
 * @experimental
 */
export type RecordFields<T> = T extends {
    readonly typed: true;
    readonly versions: readonly [...unknown[], { readonly fields: infer D }];
}
    ? {
          -readonly [K in keyof D as D[K] extends { optional: true } ? never : K]: RecordValue<
              D[K]
          >;
      } & {
          -readonly [K in keyof D as D[K] extends { optional: true } ? K : never]?: RecordValue<
              D[K]
          >;
      }
    : RecordValues;

/**
 * A role in one module's sharing tree. Management never changes a person's server or conversation rights.
 * @since 1.0.0
 * @experimental
 */
export type RecordRole = "read" | "edit" | "manage";

/**
 * A one-way link to a native place or an owner-managed native group. Never delegates management.
 * @since 1.0.0
 * @experimental
 */
export type RecordPlaceSource = {
    kind: "place" | "group";
    id: string;
    access: "read" | "edit";
};

/**
 * One checked change to a sharing tree. Ids come from the current view, never names.
 * @since 1.0.0
 * @experimental
 */
export type RecordSharingChange =
    | { create: "workspace" | "project" | "group"; name: string; parent?: string }
    | { rename: string; name: string }
    | { remove: string }
    | { move: string; parent: string | null }
    | { inherit: string; access: "all" | "read" | "none" }
    | { limit: string; user: string; access: "edit" | "read" | "none" | null }
    | { bind: string; source: RecordPlaceSource | null }
    | { candidate: string; user: string; allow: boolean }
    | { member: string; user: string; include: boolean }
    | { roster: string; users: readonly string[] }
    | { session: number; place: string | "private" | null }
    | { session: number; user: string; allow: boolean }
    | { grant: string; user: string; access: RecordRole | null }
    | { grant: string; group: string; access: RecordRole | null };

/**
 * Visible sharing in one module and scope. Only an authorized manager gets controls; only the owner gets full reports.
 * @since 1.0.0
 * @experimental
 */
export interface RecordSharingView {
    revision: string;
    owner: boolean;
    places: {
        id: string;
        name: string;
        kind: "workspace" | "project";
        role: RecordRole;
        parent?: string;
        controls?: {
            inherit: "all" | "read" | "none";
            /** Owner only. Personal ceilings on inherited, group and native access, not direct grants. */
            limits?: Record<string, "edit" | "read" | "none">;
            source?: RecordPlaceSource;
            candidates: string[];
            users: Record<string, RecordRole>;
            groups: Record<string, RecordRole>;
            effective?: { user: string; role: RecordRole; via: string }[];
        };
    }[];
    groups: { id: string; name: string; parent?: string; members?: string[] }[];
    recipients: RecordRecipient[];
    /** Only the owner of an app-scoped extension tree can bind one of these native sources. */
    native?: { places: { id: string; name: string }[]; groups: { id: string; name: string }[] };
    /** Owner only, app scope. Unlisted sessions use ordinary Pocket access. */
    sessions?: {
        id: number;
        place: string | "private";
        direct: string[];
        effective: { user: string; role: "read" | "edit"; via: string }[];
    }[];
    /** Owner only. Session ids already bound to another tree cannot be reassigned here. */
    otherSessions?: number[];
    record?: {
        id: string;
        place?: string;
        groups: Record<string, "read" | "edit">;
        effective: { user: string; role: RecordRole; via: string }[];
    };
}

/**
 * A copy of the visible rows in the declared schema. Keep the revision that came with them.
 * @since 1.0.0
 * @experimental
 */
export interface RecordSnapshot<F = RecordValues> {
    revision: string;
    rows: {
        id: string;
        fields: F;
        /** Present only on a protected collection in the declaring module's owner-only route. */
        grants?: Record<string, "read" | "edit">;
        /** Direct group grants, only for the declaring module's owner-only route. */
        groups?: Record<string, "read" | "edit">;
        /** For a placed row, only in the declaring route and only if the parent is visible too. */
        place?: string;
    }[];
}

type RecordWhere<F> = {
    readonly [K in keyof F]?:
        | F[K]
        | { readonly in: readonly F[K][] }
        | { readonly ne: F[K] }
        | { readonly exists: boolean }
        | { readonly gt?: F[K]; readonly gte?: F[K]; readonly lt?: F[K]; readonly lte?: F[K] };
};
type RecordColumn<F> = keyof F & string;
type RecordNumberColumn<F> = {
    [K in RecordColumn<F>]: number extends F[K] ? K : never;
}[RecordColumn<F>];
type RecordMeasures = Record<string, number | null>;

/**
 * A page of a managed collection, optionally matched to one visible row through a declared reference. While the
 * depth feature `recordsV2` is on (the default, experimental), `RecordQueryV2` adds up to 4 named
 * `joins` instead of `join`.
 * @since 1.0.0
 * @experimental
 */
export interface RecordQuery<F = RecordValues> {
    readonly id?: string;
    readonly where?: RecordWhere<F>;
    readonly orderBy?: readonly RecordColumn<F>[];
    readonly direction?: "asc" | "desc";
    readonly join?: {
        readonly via: RecordColumn<F>;
        readonly where?: RecordWhere<RecordValues>;
        readonly orderBy?: readonly string[];
    };
    readonly count?: boolean;
    readonly groupBy?: RecordColumn<F>;
    readonly aggregate?: Readonly<
        Record<
            string,
            {
                readonly op: "sum" | "avg" | "min" | "max";
                readonly field: RecordNumberColumn<F>;
            }
        >
    >;
    readonly limit?: number;
    readonly after?: string;
}

/**
 * Revisions cover each visible collection, not just the returned window. Use them for edits.
 * @since 1.0.0
 * @experimental
 */
export interface RecordQueryResult<F = RecordValues> {
    revision: string;
    linkedRevision?: string;
    rows: (RecordSnapshot<F>["rows"][number] & { linked?: RecordSnapshot["rows"][number] })[];
    next?: string;
    count?: number;
    aggregate?: RecordMeasures;
    groups?: {
        key: string | number | boolean | null;
        count: number;
        aggregate: RecordMeasures;
        linked?: RecordSnapshot["rows"][number];
    }[];
    /** Work on authorized rows only; never includes cache or audience details. */
    plan: { index: string; probes: number; examined: number; sorted: number };
}

/**
 * Pass the original route request or a permitted tool's live execute API. A save is one transaction; await it.
 * @since 1.0.0
 * @experimental
 */
export interface ConversationRecords<F = RecordValues> {
    read(request: WebRequest | ToolCallRef): Promise<RecordSnapshot<F>>;
    query(request: WebRequest | ToolCallRef, query?: RecordQuery<F>): Promise<RecordQueryResult<F>>;
    /** The declaring owner's view of the physical rows before a required rewrite. */
    prior(request: WebRequest): Promise<RecordSnapshot & { version: number }>;
    /** Compute and stage at most one page on the declaring owner's write route. Never publishes rows. */
    rewritePage(
        request: WebRequest,
        options: { key: string; limit?: number; after?: string; restart?: true },
        compute: (page: {
            version: number;
            offset: number;
            rows: { id: string; fields: RecordValues }[];
        }) => readonly { id: string; fields: F }[] | Promise<readonly { id: string; fields: F }[]>,
    ): Promise<{ revision: string; token: string; staged: number; total: number; ready: boolean }>;
    /** Discard only the named unfinished generation. Does not alter the collection or its recovery point. */
    discardRewrite(request: WebRequest, token: string): Promise<void>;
    save(
        request: WebRequest | ToolCallRef,
        revision: string,
        changes: readonly (
            | { add: F; place?: string }
            | { replace: string; fields: F }
            | { remove: string }
            | { grant: string; user: string; access: "read" | "edit" | null }
            | { grant: string; group: string; access: "read" | "edit" | null }
            | { place: string; parent: string | null }
        )[],
    ): Promise<RecordSnapshot<F>>;
    recipients(request: WebRequest): Promise<RecordRecipient[]>;
    readonly sharing: {
        read(request: WebRequest, row?: string): Promise<RecordSharingView>;
        change(
            request: WebRequest,
            revision: string,
            change: RecordSharingChange,
        ): Promise<RecordSharingView>;
    };
}

/**
 * One to four managed collections in one scope (one to eight while the depth feature `recordsV2` is on,
 * the default, experimental). Only a reference field can resolve `@alias` in this batch.
 * @since 1.0.0
 * @experimental
 */
export type RecordBatch = Readonly<
    Record<
        string,
        {
            readonly revision: string;
            readonly changes: readonly (
                | Parameters<ConversationRecords["save"]>[2][number]
                | { add: Record<string, string | number | boolean>; as: string; place?: string }
                | { rewrite: readonly { id: string; fields: RecordValues }[] }
                | { rewriteStaged: string }
            )[];
        }
    >
>;

/**
 * A bridge to this module's existing list. Pass the exact result of this request's snapshot, even if absent.
 * A drift result permits only a separate, explicit reconciliation. Never retry automatically.
 * @since 1.0.0
 * @experimental
 */
export interface AdoptedRecords<T extends JsonObject> {
    read(
        request: ConversationWebRequest,
        primary: Readonly<T> | undefined,
    ): Promise<RecordSnapshot | { drift: string }>;
    save(
        request: ConversationWebRequest,
        primary: Readonly<T> | undefined,
        revision: string,
        changes: readonly (
            | { add: Record<string, string | number | boolean> }
            | Exclude<
                  Parameters<ConversationRecords["save"]>[2][number],
                  { grant: string } | { place: string } | { add: unknown }
              >
        )[],
    ): Promise<RecordSnapshot>;
    reconcile(
        request: ConversationWebRequest,
        primary: Readonly<T> | undefined,
        drift: string,
    ): Promise<RecordSnapshot>;
}

/**
 * What a module adds to the app: the second argument of its default export. Register routes, the browser module,
 * commands, and presentations while the module loads. They go when this version of the module goes.
 * @since 0.14.0
 */
export interface Web {
    /**
     * The version of the extension API.
     * @since 0.14.0
     */
    readonly api: number;
    /**
     * The module's name: its file's name without `.ts`.
     * @since 0.14.0
     */
    readonly module: string;
    /**
     * Adds a route at `/api/x/<module>/<path>`. A part of `path` written `:name` matches any one part.
     * @since 0.14.0
     */
    route(
        method: WebMethod,
        path: string,
        handle: WebHandler,
        options?: { access?: WebAccess },
    ): void;
    /**
     * Binds the path parameter named by options.conversation to a visible source before calling the handler.
     * GET requires seeing; all other methods also require steering and the turn.
     * @since 0.16.0
     */
    conversationRoute(
        method: WebMethod,
        path: string,
        handle: (request: ConversationWebRequest) => unknown,
        options: { conversation: string; access?: WebAccess },
    ): void;
    /**
     * Declare this drop-in's record set while loading. Supply all versions in order, starting with 1.
     * @since 1.0.0
     * @experimental
     * @deprecated Use `web.data` (beta 5): this stays a working alias over the same engine.
     */
    records<const T extends readonly RecordVersion[] | RecordOptions>(
        name: string,
        versions: T,
    ): ConversationRecords<RecordFields<T>>;
    /**
     * The native session sharing tree. Only this module's own live requests. Owner actions need an owner-only route.
     * @since 1.0.0
     * @experimental
     */
    readonly sharing: {
        read(request: WebRequest): Promise<RecordSharingView>;
        change(
            request: WebRequest,
            revision: string,
            change: RecordSharingChange,
        ): Promise<RecordSharingView>;
    };
    /**
     * Save a batch in one transaction. Key both changes and returned snapshots by collection name.
     * @since 1.0.0
     * @experimental
     * @deprecated Use `web.data.transaction` (beta 5): this stays a working alias.
     */
    saveRecords(
        request: WebRequest | ToolCallRef,
        batch: RecordBatch,
    ): Promise<Record<string, RecordSnapshot>>;
    /**
     * Opt into checked evolution of this drop-in's existing v1 list. Keep its original token and retire raw writers.
     * @since 1.0.0
     * @experimental
     * @deprecated Use `web.data` (beta 5): this stays for compatibility.
     */
    adoptRecords<T extends { rows: { id: string }[] }>(
        name: string,
        primary: ConversationDocToken<T>,
        versions: readonly RecordVersion[],
    ): AdoptedRecords<T>;
    /**
     * Sets the browser module: a `.js` file beside the module, or a folder with an `index.js`.
     * @since 0.14.0
     */
    client(
        entry: string,
        options?: { access?: WebAccess; transcript?: true; editor?: true; screens?: true },
    ): void;
    /**
     * Adds the command `/name` to the message box.
     * @since 0.14.0
     */
    command(name: string, command: Command): void;
    /**
     * Says how an input this module sends shows in the transcript, while the module is on. The model still reads
     * the message in full. `kind` is `x.<module>.<name>`. An optional `userPrefix` matches only a user message
     * nobody wrote.
     * @since 0.28.0
     * @experimental
     */
    presentEntry(spec: PresentEntry): void;
    /**
     * Adds a component to surfaces (Pi's cards, the `ui` tool), while the module is on. `type` is
     * `x.<module>.<Name>`. The server checks a card's use of it against `props` and `bind`; its browser half is
     * `pocket.surfaceComponent`.
     * @since 0.31.0
     * @experimental
     */
    surfaceComponent(spec: SurfaceComponentSpec): void;
    /**
     * Sends an event to the browser module: to everyone it loads for, or to the person `to`. It never throws.
     * @since 0.14.0
     */
    send(event: string, data?: unknown, options?: { to?: string }): void;
    /**
     * Makes an error for a route or command to throw. The person who asked gets `status` and `message` as they are.
     * @since 0.14.0
     */
    error(status: number, message: string): Error;
    /**
     * Runs `dispose` when this version goes. It can return a promise. Older servers give no reason.
     * @since 0.14.0
     */
    onDispose(dispose: (reason: "reload" | "off" | "stop") => unknown): void;
    /**
     * Draws the module's public pages: what anyone with one of its links sees at `/l/<token>`, with no sign-in. One
     * handler for each module.
     * @since 0.22.0
     * @experimental
     */
    publicPage(handle: PublicPageHandler): void;
    /**
     * Makes, lists, and ends the module's public links. It works while the module runs, not only while it loads.
     * @since 0.22.0
     * @experimental
     */
    readonly links: PublicLinks;
    /**
     * Offers other modules an object of this module's own, which they get with `web.use(module)`. One for each module, while it loads.
     * An optional capability lets peers find a live provider by `cap:<name>`. This gives no permission.
     * @since 0.22.0
     * @experimental
     */
    provide(service: object, options?: { capability: string }): void;
    /**
     * The service a module offers now. Ask again each time: a reload replaces it. `T` is your expectation, not a runtime check.
     * @since 0.22.0
     * @experimental
     */
    use(module: string): unknown;
    use<T>(module: string): T | undefined;
    /**
     * Calls `listener` when a module's service comes, changes, or goes. Returns how to stop. It stops when this version of the module goes.
     * @since 0.22.0
     * @experimental
     */
    onService(module: string, listener: () => void): () => void;
    /**
     * Declares the module's settings, while it loads. Core keeps the owner's values, and shows the settings in the
     * Extensions sheet. Its browser module reads them in the tabs of the people it is for, or of fewer with `access`
     * (experimental since 1.0.0). Only the owner changes them.
     * @since 0.22.0
     * @experimental
     */
    settings(fields: readonly SettingField[], options?: { access?: WebAccess }): void;
    /**
     * Declares non-secret preferences for the browser module, separate for each person. Declare once while loading.
     * @since 1.0.0
     * @experimental
     */
    preferences(fields: readonly (SettingField & { secret?: false })[]): void;
    /**
     * A setting's value now: the owner's, or its default.
     * @since 0.22.0
     * @experimental
     */
    setting(name: string): SettingValue | undefined;
    /**
     * Calls `listener` when the owner changes the module's settings. Returns how to stop. It stops when this version of the module goes.
     * @since 0.22.0
     * @experimental
     */
    onSettings(listener: () => void): () => void;
    /**
     * Opens the module's own SQLite store (`pi-pocket/store`). Present only while the depth feature
     * `ownedStores` is on: check that it is there. Declare it once while the module loads.
     * @since 1.0.0
     * @experimental
     * @deprecated Use `web.data` with the schema in the manifest (beta 5): this stays a working alias.
     */
    store?<Q extends Record<string, OwnedQueryDef>>(spec: OwnedStoreSpec<Q>): OwnedStore<Q>;
    /**
     * Declares the module's agent facet: a file in the module's own folder that runs in each session's agent process.
     * Present only while the depth feature `agentFacets` is on. Declare it once while the module loads.
     * @since 1.0.0
     * @experimental
     * @deprecated Use the manifest's `agent.entry` (beta 5): this is read as it.
     */
    agentFacet?(entry: string, options?: AgentFacetOptions): void;
    /**
     * Answers the agent facet's `serverCall`s, by method. Present only while the depth feature `agentFacets` is on.
     * @since 1.0.0
     * @experimental
     */
    agentRpc?(handlers: Readonly<Record<string, AgentRpcHandler>>): void;
    /**
     * Declares a knot type, `<module>.<name>`. Present only while the depth feature `universalKnots` is on.
     * @since 1.0.0
     * @experimental
     */
    defineKnotType?<S extends KnotSummary = KnotSummary>(spec: KnotTypeSpec<S>): KnotTypeHandle<S>;
    /**
     * Declares a knot interface, `cap:<name>`. Present only while the depth feature `universalKnots` is on.
     * @since 1.0.0
     * @experimental
     */
    defineKnotInterface?(spec: KnotInterfaceSpec): void;
    /**
     * Knots, checked against the live role of the request or tool call. Present only while the depth feature
     * `universalKnots` is on.
     * @since 1.0.0
     * @experimental
     */
    readonly knots?: KnotsApi;
    /**
     * The module's tables, declared in its manifest (`pocket.json`): rows, queries, watches, transactions and jobs over
     * both storage tiers. A member that this Pi Pocket cannot give throws `feature_unavailable`, so the module does not
     * load.
     * @since unreleased
     * @experimental
     */
    readonly data: WebData;
    /**
     * Loads a prebuilt native addon of this module (the manifest's `build.native`), checked against its build receipt.
     * Throws `feature_unavailable` where machine builds are off.
     * @since unreleased
     * @experimental
     */
    native<T = unknown>(addonName: string): T;
}

// ─── Commands ────────────────────────────────────────────────────────────────

/**
 * A command that people run from the message box, without asking Pi.
 * @since 0.14.0
 */
export interface Command {
    /**
     * What the command does, for the message box's suggestions.
     * @since 0.14.0
     */
    description: string;
    /**
     * A hint for the arguments, in words, such as `"[zone]"`.
     * @since 0.14.0
     */
    args?: string;
    /**
     * Who can run it: `"conversation"`, a person who can steer the session; `"global"`, the owner alone.
     * @since 0.14.0
     */
    scope: "conversation" | "global";
    /**
     * Runs the command. `args` is all the text after the name.
     * @since 0.14.0
     */
    handler(args: string, context: CommandContext): CommandResult | Promise<CommandResult>;
}

/**
 * Who ran a command and where, with the durable task that runs it.
 * @since 0.14.0
 */
export interface CommandContext {
    /**
     * The person who ran the command.
     * @since 0.14.0
     */
    readonly user: Person;
    /**
     * The session where the person ran it.
     * @since 0.14.0
     */
    readonly conversationId: ConversationId;
    /**
     * The session's folder.
     * @since 0.14.0
     */
    readonly cwd: string;
    /**
     * Aborts when a person stops the command.
     * @since 0.14.0
     */
    readonly signal: AbortSignal;
    /**
     * Reads a document: `ctx.snapshot(Doc, ctx.conversationId, ctx.context)`.
     * @since 0.14.0
     */
    readonly snapshot: DocumentReader["snapshot"];
    /**
     * The task's context, for `snapshot` and other calls to Pi Durable.
     * @since 0.14.0
     */
    readonly context: Context;
    /**
     * Changes documents in one commit, and returns what `change` returns.
     * @since 0.14.0
     */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/**
 * What a command returns: a notice for the person who ran it, or a card of plain text in the session.
 * @since 0.14.0
 */
export type CommandResult =
    { type: "toast"; level: NoticeLevel; message: string } | { type: "card"; output: string };

// ─── pocket: the browser module's API ────────────────────────────────────────

/**
 * A browser module: the `.js` file that the app loads in the tabs of the people it is for.
 * @since 0.14.0
 */
export interface BrowserModule {
    /**
     * Sets up the browser module. A function that it returns runs when this version goes.
     * @since 0.14.0
     */
    default(pocket: Pocket): void | (() => void) | Promise<void | (() => void)>;
    /**
     * The version of the extension API that the browser module needs.
     * @since 0.14.0
     */
    pocketApi?: number;
    /**
     * Optional named export. Type it as `BrowserService<Contracts, Current>`.
     * @since 1.0.0
     * @experimental
     */
    pocketService?: object;
}

type ServiceMethod = (...args: never[]) => unknown;
type ServiceNames<T> = { [M in keyof T]-?: true };
type ServiceMapping<Old extends ServiceMethod, Now> = {
    [M in keyof Now]: Now[M] extends ServiceMethod
        ? { to: M; args: (...args: Parameters<Old>) => Parameters<Now[M]> } & (ReturnType<
              Now[M]
          > extends ReturnType<Old>
              ? { result?: (value: ReturnType<Now[M]>) => ReturnType<Old> }
              : { result: (value: ReturnType<Now[M]>) => ReturnType<Old> })
        : never;
}[keyof Now];

/**
 * A browser module's synchronous `pocketService` export. `C` maps version numbers to method signatures.
 * @since 1.0.0
 * @experimental
 */
export type BrowserService<
    C extends { [V in keyof C]: { [M in keyof C[V]]: ServiceMethod } },
    Current extends keyof C & number,
> = {
    version: Current;
    contracts: { [V in keyof C]: ServiceNames<C[V]> };
    methods: {
        [M in keyof C[Current]]: (
            pocket: Pocket,
            ...args: Parameters<C[Current][M]>
        ) => ReturnType<C[Current][M]>;
    };
    accepts: {
        [V in Exclude<keyof C, Current>]:
            | {
                  [M in keyof C[V]]: ServiceMapping<C[V][M], C[Current]>;
              }
            | null;
    };
};

/**
 * A lookup for one version. `refresh()` asks again for the same contract in the same visit.
 * @since 1.0.0
 * @experimental
 */
export type ServiceResolution<Methods> =
    | { status: "unavailable" | "incompatible" }
    | { status: "ready"; service: Readonly<Methods>; refresh(): ServiceResolution<Methods> };

/**
 * What a rail button, menu row, or launcher action does when a person uses it: exactly one of these. `panel` (since
 * 0.19.0) opens one of the module's panels.
 * @since 0.14.0
 */
export type Action =
    | { page: string; sheet?: never; panel?: never; run?: never }
    | { sheet: string; page?: never; panel?: never; run?: never }
    | { panel: string; page?: never; sheet?: never; run?: never }
    | { run: () => unknown; page?: never; sheet?: never; panel?: never };

/**
 * One of several pins that a rail item gives at once.
 * @since 1.0.0
 * @experimental
 */
export interface RailPin {
    /** Its name among the pins. `title` without one. */
    id?: string;
    title: string;
    /** The words under it, when `title` is too long. */
    label?: string;
    icon?: string;
    iconPath?: string;
    badge?: number | string | null | false;
    /** It shows as on. */
    open?: boolean;
    /** A press turns it on or off. */
    toggles?: boolean;
    /** Something behind it needs attention. */
    alert?: boolean;
    /** The id of the widget that it opens: while that widget says something short, it shows in the icon's place. */
    widget?: string;
    run(): unknown;
}

/**
 * A button on the rail.
 * @since 0.14.0
 */
export type RailSpec = (
    | Action
    | {
          /**
           * The pins that show now, for a list that changes, 40 at most. It has no row in Tools.
           * @since 1.0.0
           * @experimental
           */
          pins: () => readonly RailPin[];
          page?: never;
          sheet?: never;
          panel?: never;
          run?: never;
      }
) & {
    /**
     * The button's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The button's label.
     * @since 0.14.0
     */
    title: string;
    /**
     * The name of one of the app's icons.
     * @since 0.14.0
     */
    icon?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.14.0
     */
    iconPath?: string;
    /**
     * A short count or word on the button.
     * @since 0.14.0
     */
    badge?: number | string | null | false;
    /**
     * The words under its pin in the rail, when `title` is too long for it.
     * @since 1.0.0
     * @experimental
     */
    label?: string;
    /**
     * Where it goes: a row in Tools (the default) or Activity, which the person can pin, or with `"navigation"` a place of its
     * own in the rail and in a phone's bar.
     * @since 1.0.0
     * @experimental
     */
    group?: "tools" | "activity" | "navigation";
    /**
     * Whether the button is available now. A failed check hides it.
     * @since 1.0.0
     * @experimental
     */
    available?: () => boolean;
    /**
     * With `group: "navigation"`: whether it shows in this place. `touchWide` is a large touch screen. Without it, it shows in
     * both.
     * @since 1.0.0
     * @experimental
     */
    shows?: (where: { location: "bar" | "rail"; touchWide: boolean }) => boolean;
    /**
     * The pin's tooltip now, instead of `title`.
     * @since 1.0.0
     * @experimental
     */
    getTitle?: () => string;
    /**
     * Short words after the label in the row, instead of the badge.
     * @since 1.0.0
     * @experimental
     */
    getHint?: () => string;
    /**
     * The current badge, instead of a fixed one.
     * @since 1.0.0
     * @experimental
     */
    getBadge?: () => number | string;
    /**
     * Whether it is on now, for a `run` that turns something on and off.
     * @since 1.0.0
     * @experimental
     */
    pressed?: () => boolean;
    /**
     * Whether what it opens shows now, for a `run` that opens one of the app's sheets.
     * @since 1.0.0
     * @experimental
     */
    current?: () => boolean;
    /**
     * Whether something works behind it now.
     * @since 1.0.0
     * @experimental
     */
    lit?: () => boolean;
    /**
     * Whether there is something new behind it: a dot.
     * @since 1.0.0
     * @experimental
     */
    news?: () => boolean;
    /**
     * Whether something behind it needs attention: a mark on the pin.
     * @since 1.0.0
     * @experimental
     */
    alert?: () => boolean;
    /**
     * Runs as the pointer goes down on it, before `run`: to load ahead, or to hear a hold. `leave` closes the sheet or drawer
     * that the button is in.
     * @since 1.0.0
     * @experimental
     */
    press?: (event: PointerEvent, leave: () => void) => void;
    /**
     * With `true`, `run` leaves the menu open, as in a `MenuSpec`.
     * @since 1.0.0
     * @experimental
     */
    keepMenu?: boolean;
};

/**
 * A tile among the session's places, in the menu and in the sheet beside the message box.
 * @since 1.0.0
 * @experimental
 */
export type PlaceSpec = Action & {
    /** The tile's id in the module. */
    id: string;
    /** The tile's label. */
    title: string;
    /** The name of one of the app's icons. */
    icon?: string;
    /** An icon of your own: a stroked path in a 24 × 24 box. */
    iconPath?: string;
    badge?: number | string | null | false;
    /** Whether the tile is available now. A failed check hides it. */
    available?: () => boolean;
    /** The current badge, instead of a fixed one. */
    getBadge?: () => number | string;
    /** Whether it is on now. */
    pressed?: () => boolean;
    /** Whether there is something new behind it: a dot. */
    news?: () => boolean;
    /** What the dot means, in words. */
    newsLabel?: string;
    /** With `true`, `run` leaves the menu open, as in a `MenuSpec`. */
    keepMenu?: boolean;
};

/**
 * A row in the menu's App or Session group.
 * @since 0.14.0
 */
export type MenuSpec = Action & {
    /**
     * Whether the action is available now. A failed check hides it.
     * @since 1.0.0
     * @experimental
     */
    available?: () => boolean;
    /**
     * The current hint, instead of a fixed one.
     * @since 1.0.0
     * @experimental
     */
    getHint?: () => string;
    /**
     * An app icon for the menu row.
     * @since 1.0.0
     * @experimental
     */
    icon?: string;
    /**
     * A stroked path in a 24 × 24 box.
     * @since 1.0.0
     * @experimental
     */
    iconPath?: string;
    /**
     * The row's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The row's label.
     * @since 0.14.0
     */
    label: string;
    /**
     * A short hint on the right of the row.
     * @since 0.14.0
     */
    hint?: string;
    /**
     * The menu group. Defaults to "app". The others show only in a session: "session" in its menu, "agent" and
     * "automation" (since 1.0.0) on its Context page, and "activity" (since 1.0.0) under This session in Activity.
     * Older apps ignore this field and use the App group.
     * @since 0.21.0
     * @experimental
     */
    group?: "app" | "session" | "agent" | "automation" | "activity";
    /**
     * With `true`, `run` leaves the menu open. Use it for a `run` that opens one of the app's sheets: back from the
     * sheet is then the menu again. A row with `sheet` does this already.
     * @since 1.0.0
     * @experimental
     */
    keepMenu?: boolean;
};

/**
 * An action in the launcher.
 * @since 0.14.0
 */
export type LauncherSpec = Action & {
    /**
     * Whether the action is available now. A failed check hides it.
     * @since 1.0.0
     * @experimental
     */
    available?: () => boolean;
    /**
     * With `false`, the launcher has no row for it: it is there for its `slash` command and its key only.
     * @since 1.0.0
     * @experimental
     */
    listed?: boolean;
    /**
     * The current launcher label, instead of a fixed one.
     * @since 1.0.0
     * @experimental
     */
    getLabel?: () => string;
    /**
     * A display hint when the action has no bound key. It never binds a key.
     * @since 1.0.0
     * @experimental
     */
    getHint?: () => string;
    /**
     * The label in Keyboard shortcuts.
     * @since 1.0.0
     * @experimental
     */
    keyLabel?: string;
    /**
     * What the keyboard runs instead of the launcher action.
     * @since 1.0.0
     * @experimental
     */
    runKey?: () => void;
    /**
     * The app keeps the key while a panel forwards keys to a remote page.
     * @since 1.0.0
     * @experimental
     */
    overPage?: boolean;
    /**
     * A local command. It cannot replace an app command, a template or a server command.
     * @since 1.0.0
     * @experimental
     */
    slash?: {
        name: string;
        description: string;
        args?: string;
        run(arg: string): void | Promise<void>;
    };
    /**
     * The action's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The action's label.
     * @since 0.14.0
     */
    label: string;
    /**
     * A line under the label. By default, the module's title.
     * @since 0.14.0
     */
    detail?: string;
    /**
     * The name of one of the app's icons.
     * @since 0.14.0
     */
    icon?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.14.0
     */
    iconPath?: string;
    /**
     * More words that find the action when a person types them.
     * @since 0.14.0
     */
    keywords?: string[];
    /**
     * A key that runs the action, as `"Alt+Shift+D"`: with Ctrl, Alt, or Cmd, or a function key. The person's own keys
     * and the app's come first. Older apps ignore this field.
     * @since 1.0.0
     * @experimental
     */
    keys?: string;
};

/**
 * What the component of a page or sheet gets.
 * @since 0.14.0
 */
export interface PageProps {
    /**
     * The `pocket` of the module's version that added the page or sheet.
     * @since 0.14.0
     */
    pocket: Pocket;
    /**
     * For a page with address: true only: its untrusted, public piece of the address, empty at the start.
     * @since 1.0.0
     * @experimental
     */
    readonly piece?: string;
    /**
     * Closes this page or sheet while it shows. Later, it closes nothing.
     * @since 0.14.0
     */
    close(): void;
    /**
     * With a matching `draftVersion`, like `useState` for named, transient data of a page, sheet or panel. The last
     * return value says whether the value resumed. On the web the optional ref keeps a field or scroller's position.
     * @since 1.0.0
     * @experimental
     */
    useDraft?<T>(
        name: string,
        initial: T | (() => T),
        element?: { readonly current: HTMLElement | null },
    ): [T, (next: T | ((previous: T) => T)) => void, boolean];
}

/**
 * What a sheet's component gets: the props that `openSheet` gave, and `pocket` and `close`.
 * @since 0.14.0
 */
export type SheetProps<P extends object = object> = P & PageProps;

/**
 * A page in the place of the session.
 * @since 0.14.0
 */
export interface PageSpec {
    /**
     * The page's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The page's title.
     * @since 0.14.0
     */
    title: string;
    /**
     * What the page shows.
     * @since 0.14.0
     */
    component: ComponentType<PageProps & { screen?: ScreenHere }>;
    /**
     * A stable id for the shape of this page's local draft. Gives its component `useDraft` across live edits.
     * Do not use for secrets or saved data. Change this id if old drafts no longer fit.
     * @since 1.0.0
     * @experimental
     */
    draftVersion?: string;
    /**
     * What this page publishes for views and layers of other modules: nothing without it. Its component then also
     * gets `screen`, all that `use` returned.
     * @since 1.0.0
     * @experimental
     */
    screen?: ScreenSpec<PageProps>;
    /**
     * Give the page its own address on Home or the current session. Public, non-sensitive UI state only.
     * @since 1.0.0
     * @experimental
     */
    address?: boolean;
    /**
     * With `address: true`, the 1 to 32 public views an owner's command can open directly.
     * Fixed, non-sensitive names only, e.g. `review/pending`. Never identifiers or queries.
     * @since 1.0.0
     * @experimental
     */
    commandPieces?: readonly string[];
    /**
     * With `false`, Esc does not close the page.
     * @since 0.14.0
     */
    escape?: boolean;
    /**
     * With `false`, no swipe on the page goes back.
     * @since 0.14.0
     */
    swipe?: boolean;
}

/**
 * A sheet, as the app's own sheets.
 * @since 0.14.0
 */
export interface SheetSpec<P extends object = object> {
    /**
     * The sheet's id in the module.
     * @since 0.14.0
     */
    id: string;
    /**
     * The sheet's title.
     * @since 0.14.0
     */
    title: string;
    /**
     * What the sheet shows.
     * @since 0.14.0
     */
    component: ComponentType<SheetProps<P> & { screen?: ScreenHere }>;
    /**
     * A stable id for the shape of this sheet's local draft. Gives its component `useDraft` across live edits.
     * Do not use for secrets, settings or saved data. Change this id if old drafts no longer fit.
     * @since 1.0.0
     * @experimental
     */
    draftVersion?: string;
    /**
     * What this sheet publishes for views and layers of other modules: nothing without it. Its component then also
     * gets `screen`, all that `use` returned.
     * @since 1.0.0
     * @experimental
     */
    screen?: ScreenSpec<SheetProps<P>>;
    /**
     * With `true`, the sheet is wider.
     * @since 0.14.0
     */
    wide?: boolean;
    /**
     * Its width on a desktop, for what it holds: `small` (a confirm, 1 or 2 fields), `form` (settings and forms), `list`
     * (a list or a manager of items), or `wide` (a list at the left and a detail at the right). Another value is `form`.
     * It takes the place of `wide` there. Phones and tablets show the sheet as before.
     * @since 0.35.0
     * @experimental
     */
    size?: "small" | "form" | "list" | "wide";
    /**
     * With `true`, this sheet is the module's own settings view, so the Extensions inspector links to it instead of
     * rendering a duplicate generic settings form. Safe mode and unloaded modules still fall back to the generic form.
     * @since 0.34.0
     * @experimental
     */
    settings?: boolean;
}

/**
 * Props of a panel, while docked or covering the conversation.
 * @since 1.0.0
 * @experimental
 */
export interface PanelProps extends PageProps {
    /**
     * The panel is beside the conversation, not over it.
     * @since 1.0.0
     * @experimental
     */
    beside: boolean;
    /**
     * The panel is closing. Its controls must no longer take input.
     * @since 1.0.0
     * @experimental
     */
    leaving: boolean;
}

/**
 * Props of a panel or top bar control.
 * @since 1.0.0
 * @experimental
 */
export interface DockControlProps extends PageProps {
    /**
     * The target page or panel is open.
     * @since 1.0.0
     * @experimental
     */
    active: boolean;
    /**
     * Run the action, or open the panel.
     * @since 1.0.0
     * @experimental
     */
    open(): void;
}

/**
 * Controls a panel and a top bar action can both add.
 * @since 1.0.0
 * @experimental
 */
export interface DockControls {
    /**
     * Whether the action is available now. A failed check hides it.
     * @since 1.0.0
     * @experimental
     */
    available?: () => boolean;
    /**
     * A custom top bar button.
     * @since 1.0.0
     * @experimental
     */
    button?: ComponentType<DockControlProps>;
    /**
     * A tile in Places, instead of a panel’s default tile.
     * @since 1.0.0
     * @experimental
     */
    place?: ComponentType<DockControlProps>;
    /**
     * Show a dot on the Places button while the tile has news.
     * @since 1.0.0
     * @experimental
     */
    news?: () => boolean;
}

/**
 * A panel beside the conversation, where the Browser and Files panels dock; over the conversation on a narrow screen.
 * The top bar and the places get a button that opens it.
 * @since 0.19.0
 * @experimental
 */
export interface PanelSpec extends DockControls {
    /**
     * Draw the entire frame, including its close button and Back handler. Mark its root with `data-dock`.
     * @since 1.0.0
     * @experimental
     */
    frame?: "own";

    /**
     * The panel's id in the module.
     * @since 0.19.0
     * @experimental
     */
    id: string;
    /**
     * The panel's title, and its buttons' label.
     * @since 0.19.0
     * @experimental
     */
    title: string;
    /**
     * What the panel shows.
     * @since 0.19.0
     * @experimental
     */
    component: ComponentType<PanelProps & { screen?: ScreenHere }>;
    /**
     * A stable id for the shape of this panel's local draft. Not for secrets. With `frame: "own"`, put
     * registered fields and scrollers inside your single `data-dock` root.
     * @since 1.0.0
     * @experimental
     */
    draftVersion?: string;
    /**
     * What this panel publishes for views and layers of other modules: nothing without it, and not
     * with `frame: "own"`. Its component then also
     * gets `screen`, all that `use` returned.
     * @since 1.0.0
     * @experimental
     */
    screen?: ScreenSpec<PanelProps>;
    /**
     * The name of one of the app's icons, for its buttons.
     * @since 0.19.0
     * @experimental
     */
    icon?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.19.0
     * @experimental
     */
    iconPath?: string;
    /**
     * A short count or word on its buttons, as on a rail button.
     * @since 0.19.0
     * @experimental
     */
    badge?: number | string | null | false;
    /**
     * With `true`, the panel is wider beside the conversation.
     * @since 0.19.0
     * @experimental
     */
    wide?: boolean;
}

/**
 * An item in the status line under the message box, before the spend. With an action, it is a button.
 * @since 0.19.0
 * @experimental
 */
export type StatusSpec = (Action | { page?: never; sheet?: never; panel?: never; run?: never }) & {
    /**
     * The item's id in the module.
     * @since 0.19.0
     * @experimental
     */
    id: string;
    /**
     * What the item says: `"46W · 74° · 95%"`.
     * @since 0.19.0
     * @experimental
     */
    text: string;
    /**
     * What it says on a line too narrow for `text`: `"46W"`.
     * @since 0.19.0
     * @experimental
     */
    short?: string;
    /**
     * Its tooltip, and what a tap on the line says on a touch screen.
     * @since 0.19.0
     * @experimental
     */
    title?: string;
    /**
     * Its color: `"warn"`, `"error"`, or `"muted"` (greyed, as for a service that is out of reach).
     * @since 0.19.0
     * @experimental
     */
    tone?: "warn" | "error" | "muted";
    /**
     * Its name in Appearance → Layout. By default, the module's title.
     * @since 0.19.0
     * @experimental
     */
    label?: string;
} & Placement;

/**
 * Where an item goes in its slot: just before or just after another item, such as `"core:spend"`. Without either, it
 * goes in the place the slot keeps for extensions. A person's own order wins.
 * @since 0.19.0
 * @experimental
 */
export type Placement = { before?: string; after?: never } | { after?: string; before?: never };

/**
 * A button in the top bar, after `core:browser` and before `core:artifacts`, `core:people`, and the menu.
 * @since 0.19.0
 * @experimental
 */
export type TopbarSpec = Action &
    DockControls &
    Placement & {
        /**
         * The button's id in the module.
         * @since 0.19.0
         * @experimental
         */
        id: string;
        /**
         * The button's label.
         * @since 0.19.0
         * @experimental
         */
        title: string;
        /**
         * The name of one of the app's icons.
         * @since 0.19.0
         * @experimental
         */
        icon?: string;
        /**
         * An icon of your own: a stroked path in a 24 × 24 box.
         * @since 0.19.0
         * @experimental
         */
        iconPath?: string;
        /**
         * A short count or word on the button.
         * @since 0.19.0
         * @experimental
         */
        badge?: number | string | null | false;
    };

/**
 * A button on the left of the message box's row, after the app's own (Attach, the model, Plan).
 * @since 0.19.0
 * @experimental
 */
export type ComposerButtonSpec = Action &
    Omit<TopbarSpec, "place" | "news" | "available" | "button" | keyof Action> & {
        /**
         * Whether the button is in the row now. A failed check hides it. Layout still lists it.
         * @since 1.0.0
         * @experimental
         */
        available?: () => boolean;
        /**
         * Draw the button yourself, for example with words. `open` runs the action. In a narrow box the button is in the
         * row's ⋯ menu instead, by its `title` and icon. When it fails, the app draws its own.
         * @since 1.0.0
         * @experimental
         */
        button?: ComponentType<DockControlProps>;
        /**
         * Whether the button is on now, for one that turns something on and off.
         * @since 1.0.0
         * @experimental
         */
        pressed?: () => boolean;
    };

/**
 * One of Pi's answers, as an action under it gets it.
 * @since 0.19.0
 * @experimental
 */
export interface Reply {
    /**
     * The answer's id in its session.
     * @since 0.19.0
     * @experimental
     */
    readonly id: string;
    /**
     * Its words, as Markdown.
     * @since 0.19.0
     * @experimental
     */
    readonly text: string;
    /**
     * The session it is in.
     * @since 0.19.0
     * @experimental
     */
    readonly conversationId: number;
}

/**
 * An action under Pi's answers, before More. `run` gets the answer; a sheet gets it as the prop `reply`.
 * @since 0.19.0
 * @experimental
 */
export type ReplyActionSpec = (
    { run: (reply: Reply) => unknown; sheet?: never } | { sheet: string; run?: never }
) &
    Placement & {
        /**
         * The action's id in the module.
         * @since 0.19.0
         * @experimental
         */
        id: string;
        /**
         * The action's words.
         * @since 0.19.0
         * @experimental
         */
        label: string;
        /**
         * The name of one of the app's icons, before the words.
         * @since 0.19.0
         * @experimental
         */
        icon?: string;
        /**
         * An icon of your own: a stroked path in a 24 × 24 box.
         * @since 0.19.0
         * @experimental
         */
        iconPath?: string;
    };

/**
 * A session as the session list's extension points get it.
 * @since 0.20.0
 * @experimental
 */
export interface SessionInfo {
    /**
     * The session's id, a number as in its address (`/s/12`).
     * @since 0.20.0
     * @experimental
     */
    readonly id: number;
    /**
     * Its title.
     * @since 0.20.0
     * @experimental
     */
    readonly title: string;
    /**
     * Its folder.
     * @since 0.20.0
     * @experimental
     */
    readonly cwd: string;
    /**
     * Whether it is archived.
     * @since 0.20.0
     * @experimental
     */
    readonly archived: boolean;
    /**
     * When it last moved up the list, in milliseconds since 1970.
     * @since 0.20.0
     * @experimental
     */
    readonly updatedAt: number;
}

/**
 * A chip under a session's title.
 * @since 0.20.0
 * @experimental
 */
export interface SessionChip {
    /**
     * Its words, cut to 32 characters.
     * @since 0.20.0
     * @experimental
     */
    label: string;
    /**
     * Its tooltip. By default, its label.
     * @since 0.20.0
     * @experimental
     */
    title?: string;
    /**
     * What a tap on it does. Without it, the chip only shows, and a tap opens the session.
     * @since 0.20.0
     * @experimental
     */
    run?: () => unknown;
}

/**
 * Chips under the titles of session rows. Each row calls `chips` when it draws; unchanged rows can skip a draw.
 * @since 0.20.0
 * @experimental
 */
export interface SessionChipsSpec {
    /**
     * The chips' id in the module.
     * @since 0.20.0
     * @experimental
     */
    id: string;
    /**
     * The chips for a session: up to 10 show (6 before 0.33.0), wrapped onto as many lines as they need. Keep it fast,
     * and do not call `pocket` in it.
     * @since 0.20.0
     * @experimental
     */
    chips: (session: SessionInfo) => readonly SessionChip[];
}

/**
 * An action on one or more sessions. `run` gets their ids; a sheet gets them as the prop `sessions`.
 * @since 0.20.0
 * @experimental
 */
export type SessionActionSpec = (
    | { run: (sessions: readonly number[]) => unknown; sheet?: never }
    | { sheet: string; run?: never }
) & {
    /**
     * The action's id in the module.
     * @since 0.20.0
     * @experimental
     */
    id: string;
    /**
     * The action's words, cut to 24 characters.
     * @since 0.20.0
     * @experimental
     */
    label: string;
    /**
     * Who it shows to: `"steer"` (by default), people who can steer, or `"view"`, viewers too.
     * @since 0.20.0
     * @experimental
     */
    access?: "steer" | "view";
    /**
     * The name of one of the app's icons. It draws on rows only with `row: true`: otherwise the action shows by its
     * label in the row's menu, its long-press sheet, and the selection bar.
     * @since 0.20.0
     * @experimental
     */
    icon?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.20.0
     * @experimental
     */
    iconPath?: string;
    /**
     * Also draws the action as a button with its icon at the right end of each session row, shown on hover or keyboard
     * focus in the row (not on touch screens, where the long-press sheet has it). A row shows the first 2. Its `run`
     * gets `[id]`, that row's session.
     * @since 0.32.0
     * @experimental
     */
    row?: boolean;
};

/**
 * A filter button beside the session search. A tap does its one thing, such as open a sheet that sets `match`.
 * @since 0.20.0
 * @experimental
 */
export type SessionFilterSpec = Action & {
    /**
     * The button's id in the module.
     * @since 0.20.0
     * @experimental
     */
    id: string;
    /**
     * The button's label.
     * @since 0.20.0
     * @experimental
     */
    title: string;
    /**
     * The name of one of the app's icons.
     * @since 0.20.0
     * @experimental
     */
    icon?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.20.0
     * @experimental
     */
    iconPath?: string;
    /**
     * A short count or word on the button, such as how many choices are on.
     * @since 0.20.0
     * @experimental
     */
    badge?: number | string | null | false;
    /**
     * Whether the list keeps a session. While it is set, the filter is on and the button is lit; null turns it off.
     * @since 0.20.0
     * @experimental
     */
    match?: ((session: SessionInfo) => boolean) | null;
    /**
     * Runs when a person starts a session with New in the session list while the filter is on. It gets the new
     * session's id, so that the module can make it meet the filter.
     * @since 0.20.0
     * @experimental
     */
    started?: (id: number) => unknown;
};

/**
 * Words that find sessions. The session list's search and the launcher call `words` for each session as they search.
 * @since 0.20.0
 * @experimental
 */
export interface SessionSearchSpec {
    /**
     * The words' id in the module.
     * @since 0.20.0
     * @experimental
     */
    id: string;
    /**
     * The words for a session: up to 32. Keep it fast, and do not call `pocket` in it.
     * @since 0.20.0
     * @experimental
     */
    words: (session: SessionInfo) => readonly string[];
}

/**
 * What `pocket.messages` reads.
 * @since 0.20.0
 * @experimental
 */
export interface MessagesOptions {
    /**
     * The cursor a page gave, for the messages before it. Null or none: the newest.
     * @since 0.20.0
     * @experimental
     */
    before?: string | null;
    /**
     * How many messages, from 1 to 200. Default 50.
     * @since 0.20.0
     * @experimental
     */
    limit?: number;
    /**
     * Stops the read: the promise rejects with an AbortError.
     * @since 0.20.0
     * @experimental
     */
    signal?: AbortSignal;
}

/**
 * A page of the people's messages in a session, oldest first.
 * @since 0.20.0
 * @experimental
 */
export interface MessagePage {
    /**
     * The session the page is from: the one the tab showed when it was asked for.
     * @since 0.20.0
     * @experimental
     */
    readonly conversationId: number | null;
    /**
     * The messages, oldest first.
     * @since 0.20.0
     * @experimental
     */
    readonly messages: readonly MessageInfo[];
    /**
     * The cursor for the page before this one, or null at the start.
     * @since 0.20.0
     * @experimental
     */
    readonly before: string | null;
}

/**
 * A person's message in a session.
 * @since 0.20.0
 * @experimental
 */
export interface MessageInfo {
    /**
     * The message's id, for `pocket.reveal`. It names this message only, also after a reload.
     * @since 0.20.0
     * @experimental
     */
    readonly id: string;
    /**
     * What the person wrote, without attached files: up to 1,000 characters.
     * @since 0.20.0
     * @experimental
     */
    readonly text: string;
    /**
     * Whether `text` was cut.
     * @since 0.20.0
     * @experimental
     */
    readonly clipped: boolean;
    /**
     * Who wrote it, when known.
     * @since 0.20.0
     * @experimental
     */
    readonly by: { readonly id: string | null; readonly name: string | null };
    /**
     * When it was sent, in milliseconds since 1970 on the server's clock, when known.
     * @since 0.20.0
     * @experimental
     */
    readonly at: number | null;
}

/**
 * A message box, as a key's `run` gets it: its text and selection when the key came, and `set`.
 * @since 0.20.0
 * @experimental
 */
export interface ComposerBox {
    /**
     * Which box: the session's message box, or PiP's.
     * @since 0.20.0
     * @experimental
     */
    readonly where: "session" | "pip";
    /**
     * The box's text when the key came.
     * @since 0.20.0
     * @experimental
     */
    readonly text: string;
    /**
     * Where the selection starts: the caret, when nothing is selected.
     * @since 0.20.0
     * @experimental
     */
    readonly start: number;
    /**
     * Where the selection ends: `start`, when nothing is selected.
     * @since 0.20.0
     * @experimental
     */
    readonly end: number;
    /**
     * Writes new text, as typing does, so the draft is kept, and puts the caret at `start` (default: the end), or
     * selects up to `end`.
     * @since 0.20.0
     * @experimental
     */
    set(text: string, start?: number, end?: number): void;
}

/**
 * A key in the message boxes, the session's and PiP's. It comes before the box's own keys.
 * @since 0.20.0
 * @experimental
 */
export interface ComposerKeySpec {
    /**
     * The key's id in the module.
     * @since 0.20.0
     * @experimental
     */
    id: string;
    /**
     * The key, such as `"Ctrl+W"`, `"Alt+Backspace"`, or `"Mod+Shift+K"`, or a list of up to 8.
     * @since 0.20.0
     * @experimental
     */
    keys: string | readonly string[];
    /**
     * What it does, for the Keyboard shortcuts sheet.
     * @since 0.20.0
     * @experimental
     */
    label: string;
    /**
     * Runs when the key is pressed in a box. Return `false` to let the key through; anything else takes it.
     * @since 0.20.0
     * @experimental
     */
    run: (box: ComposerBox) => unknown;
}

/**
 * A recognizer for the mic in the message boxes, the session's and PiP's. While a module gives one, dictation uses it
 * in place of the browser's own speech recognition, and the mic shows in browsers that have none.
 * @since 0.32.0
 * @experimental
 */
export interface DictationSpec {
    /**
     * The recognizer's id in the module.
     * @since 0.32.0
     * @experimental
     */
    id: string;
    /**
     * Its name, for the mic's tooltip: "Dictate with <label>".
     * @since 0.32.0
     * @experimental
     */
    label: string;
    /**
     * Makes a new recognizer for one dictation.
     * @since 0.32.0
     * @experimental
     */
    recognition: () => DictationRecognition;
}

/**
 * The part of the Web Speech API's `SpeechRecognition` that dictation uses. The app sets `lang`, `continuous`, and
 * `interimResults`, sets the handlers, then calls `start`. `stop` ends it and keeps what is heard until `onend`;
 * `abort` ends it at once.
 * @since 0.32.0
 * @experimental
 */
export interface DictationRecognition {
    /**
     * The language the browser is set to, such as `"en-US"`.
     * @since 0.32.0
     * @experimental
     */
    lang: string;
    /**
     * Always `true`: it listens until it is stopped.
     * @since 0.32.0
     * @experimental
     */
    continuous: boolean;
    /**
     * Always `true`: give results that may still change.
     * @since 0.32.0
     * @experimental
     */
    interimResults: boolean;
    /**
     * Gets all the results so far, each settled (`isFinal`) or not; settled ones come first and do not change.
     * @since 0.32.0
     * @experimental
     */
    onresult: ((event: DictationResultEvent) => void) | null;
    /**
     * Optional normalized microphone level (`0` to `1`), called while listening so visuals such as Assistant mode can
     * react to the voice without opening a second microphone stream.
     * @since 0.32.0
     * @experimental
     */
    onlevel?: ((level: number) => void) | null;
    /**
     * Gets an error: a Web Speech API code such as `"not-allowed"` or `"audio-capture"`, and words of its own if it
     * wants. `"aborted"` shows nothing.
     * @since 0.32.0
     * @experimental
     */
    onerror: ((event: { error: string; message?: string }) => void) | null;
    /**
     * Called once when it stops listening, after the last results.
     * @since 0.32.0
     * @experimental
     */
    onend: (() => void) | null;
    /**
     * Starts listening.
     * @since 0.32.0
     * @experimental
     */
    start(): void;
    /**
     * Stops listening, and gives what is still coming as results before `onend`.
     * @since 0.32.0
     * @experimental
     */
    stop(): void;
    /**
     * Stops at once; results that come later are not used.
     * @since 0.32.0
     * @experimental
     */
    abort(): void;
}

/**
 * The results a recognizer gives: each a list of alternatives, of which the app reads the first.
 * @since 0.32.0
 * @experimental
 */
export interface DictationResultEvent {
    /**
     * All results so far, as `SpeechRecognitionResultList` has them.
     * @since 0.32.0
     * @experimental
     */
    results: ArrayLike<{ readonly isFinal: boolean; readonly 0: { readonly transcript: string } }>;
}

/**
 * A speech provider for Assistant mode's spoken replies. When several modules register one, the first in the server's
 * order is used.
 * @since 0.32.0
 * @experimental
 */
export interface SpeechSpec {
    /**
     * The provider's id in the module.
     * @since 0.32.0
     * @experimental
     */
    id: string;
    /**
     * Its name, shown in App settings beside Spoken replies.
     * @since 0.32.0
     * @experimental
     */
    label: string;
    /**
     * Speaks plain text (Markdown stripped, code blocks replaced by "a code block", capped at about 2,000 characters).
     * Resolves when playback finishes; aborting `options.signal` must stop playback at once. Reject with an error whose
     * `name` is `"NotAllowedError"` when the device blocks sound until a tap: the app then keeps the words for a tap
     * to play, with no error notice. Any other rejection (not an abort) shows an error notice.
     * @since 0.32.0
     * @experimental
     */
    speak: (text: string, options: SpeechOptions) => Promise<void>;
    /**
     * Optional hint called once when PiP's answer first starts streaming (with the plain text so far) so a
     * server-backed speech engine can warm up, and with `{ prefetch: true }` when a second spoken part is ready
     * while an earlier acknowledgement is still playing so playback can continue without a gap.
     * @since 0.32.0
     * @experimental
     */
    prepare?: (text: string, options?: { prefetch?: boolean }) => void;
    /**
     * Optional hook called synchronously inside user gestures (holding to talk or turning Spoken replies on) so a
     * Web Audio provider can create and resume a shared `AudioContext` on mobile browsers.
     * @since 0.32.0
     * @experimental
     */
    unlock?: () => void;
}

/**
 * Options passed to `SpeechSpec.speak`.
 * @since 0.32.0
 * @experimental
 */
export interface SpeechOptions {
    /**
     * Aborted when the user clicks Stop, presses Escape, closes Assistant mode, or starts a follow-up.
     * @since 0.32.0
     * @experimental
     */
    signal: AbortSignal;
    /**
     * Optional callback for the spoken output level (`0` to `1`, around 30 times a second) so Assistant mode's
     * waveform follows the voice. Without it, the strands move in a gentle synthetic rhythm.
     * @since 0.32.0
     * @experimental
     */
    onlevel?: (level: number) => void;
}

/**
 * A place in the app built from named items: `"topbar"` (the buttons after the session's title), `"status"` (the
 * status line under the message box), `"places"` (the tiles of the places and the menu), `"composer"` (the buttons on
 * the left of the message box's row), `"reply"` (the actions under Pi's answers), or `"rail"` (navigation, since 1.0.0).
 * @since 0.19.0
 * @experimental
 */
export type SlotName = "topbar" | "status" | "places" | "composer" | "reply" | "rail";

/**
 * A session in a view. The state is the same as on a session row. A linked session has a parent.
 * @since 1.0.0
 * @experimental
 */
export interface ViewSession extends SessionInfo {
    readonly state: "waiting" | "limited" | "working" | "failed" | "done" | "idle";
    readonly running: boolean;
    readonly needsYou: "ask" | "failed" | "agents" | null;
    readonly unread: boolean;
    readonly pinned: boolean;
    readonly parentId: number | null;
}

type ViewData<Model, Actions, Parts extends string> = {
    readonly model: Readonly<Model>;
    readonly actions: Readonly<Actions>;
    readonly parts: Readonly<Record<Parts, FunctionComponent>>;
};

type TranscriptValue =
    | null
    | boolean
    | number
    | string
    | readonly TranscriptValue[]
    | { readonly [key: string]: TranscriptValue };
type TranscriptTiming = Readonly<{ startedAt: number; firstTokenAt?: number; endedAt: number }>;
type TranscriptInput = Readonly<{
    type: "toolCall";
    id: string;
    name: string;
    args: Readonly<Record<string, TranscriptValue>>;
    /** Original lengths of fields clipped in this preview. */
    clipped?: Readonly<Record<string, number>>;
    partial?: boolean;
    withheld?: true;
}>;
type TranscriptBlock =
    | TranscriptInput
    | Readonly<{ type: "text"; text: string }>
    | Readonly<{ type: "thinking"; text?: string; withheld?: true }>;
type TranscriptOutput = Readonly<{
    callId: string;
    name: string;
    details?: TranscriptValue;
    /** Retained codemode summaries, in order, not independently stored entries. */
    nested?: readonly Readonly<{
        name: string;
        status: string;
        path?: string;
        durationMs?: number;
        error?: string;
    }>[];
    detailsClipped?: boolean;
    /** Original length when the server had to shorten the output. */
    clipped?: number;
}>;
type TranscriptSlot = TranscriptOutput &
    Readonly<{ status: "pending" | "running" | "waiting" | "sleeping" | "done"; output?: string }>;
type TranscriptResult = TranscriptOutput &
    Readonly<{
        id: number;
        kind: "toolResult";
        at?: number;
        text: string;
        isError: boolean;
        images?: number;
        partial?: boolean;
    }>;

/** A displayed durable entry. No provider payloads, approval forms or hidden thought text.
 * @since 1.0.0
 * @experimental
 */
export type TranscriptEntry = Readonly<{
    id: number;
    author?: Readonly<{ id: string; name: string | null; mine: boolean }>;
}> &
    (
        | TranscriptResult
        | Readonly<
              | {
                    kind: "user";
                    text: string;
                    at?: number;
                    from?: string;
                    images: number;
                    files?: readonly string[];
                    presentation?: Readonly<{ entryKind: string; label: string; clipped?: number }>;
                }
              | {
                    kind: "assistant";
                    at?: number;
                    model?: string;
                    provider?: string;
                    stopReason?: string;
                    error?: string;
                    partial?: boolean;
                    timing?: TranscriptTiming;
                    blocks: readonly TranscriptBlock[];
                }
              | { kind: "reset"; text?: string }
              | { kind: "compaction"; summary: string }
              | {
                    kind: "command" | "shell";
                    command: string;
                    name: string;
                    output: string;
                    clipped?: boolean;
                    truncated?: number;
                    code?: number;
                    context?: boolean;
                    status?: "done" | "timeout" | "failed" | "interrupted" | "stopped";
                }
              | { kind: "note"; text: string; name: string }
              | { kind: "turnNote"; text: string; source: string }
              | { kind: "widgetSend"; name: string; byName: string; at?: number }
              | { kind: "fromPi"; title: string; file: string }
              | { kind: "other"; entryKind?: string }
          >
    );

/** The chosen conversation's subscription. New immutable snapshots arrive as props, including streaming updates.
 * @since 1.0.0
 * @experimental
 */
export type TranscriptReader = Readonly<{
    signal: AbortSignal;
    entries: readonly TranscriptEntry[];
    history: readonly TranscriptEntry[] | null;
    live: Readonly<{
        busy: boolean;
        compacting: boolean;
        attempt?: number;
        retry?: Readonly<{ at: number; error: string }>;
        blocks: readonly TranscriptBlock[];
        tools: readonly TranscriptSlot[];
    }>;
    /** Newest page by default. Use the oldest id as the exclusive upper bound until an empty page. */
    page(
        options?: { signal?: AbortSignal } & (
            { before?: number; around?: never } | { around: number; before?: never }
        ),
    ): Promise<readonly TranscriptEntry[]>;
    entry(id: number, signal?: AbortSignal): Promise<TranscriptEntry>;
    image(id: number, index: number, signal?: AbortSignal): Promise<Blob>;
}>;

/** A single chosen card. No page, arbitrary entry or session access.
 * @since 1.0.0
 * @experimental
 */
export type TranscriptCall = Readonly<{
    signal: AbortSignal;
    entryId: number;
    input: TranscriptInput;
    result?: TranscriptResult;
    live?: TranscriptSlot;
    full(signal?: AbortSignal): Promise<
        Readonly<{
            input: TranscriptInput;
            at?: number;
            timing?: TranscriptTiming;
            result?: TranscriptResult;
        }>
    >;
    image(index: number, signal?: AbortSignal): Promise<Blob>;
}>;

/**
 * A row of the conversation. It stays the same object for as long as what it shows is the same, so a view can skip it.
 * Put `message` and `answer` in a frame of your own with the id `anchor`, where Find and links lead. The app draws the
 * other kinds whole: `activity` (steps), `card`, and `event` (a command, a note, a divider). A `mark` is only its anchor.
 * @since 1.0.0
 * @experimental
 */
export interface TranscriptRow {
    readonly key: string;
    readonly kind: "message" | "answer" | "activity" | "card" | "event" | "mark";
    readonly id: string | null;
    readonly anchor: string | null;
    /** The person who looks wrote it. */
    readonly mine: boolean;
    /** How many blocks of words an answer has, and whether its last words are here. */
    readonly blocks: number;
    readonly end: boolean;
}

/**
 * A row of PiP's conversation in its panel. `text` is Markdown in an `answer` and a `report`, and plain text elsewhere.
 * @since 1.0.0
 * @experimental
 */
export type PipRow = { readonly key: string; readonly text: string } & (
    | {
          /** The person's own words. Mount `parts[files]` for what went with them. */
          readonly kind: "message";
          readonly quote: string | null;
          readonly files: `files:${string}` | null;
      }
    | {
          /** From a session that PiP follows, a webhook, or a watch. */
          readonly kind: "report";
          readonly label: string;
          /** What came from outside, always plain text: it is anyone's. */
          readonly data: string | null;
          readonly outcome: Readonly<{ id: string; label: string; note: string }> | null;
      }
    | {
          readonly kind: "answer";
          /** It is still being written. */
          readonly growing: boolean;
          readonly stopped: boolean;
          readonly error: string | null;
      }
    /** PiP's calls, in a few words. */
    | { readonly kind: "work"; readonly live: boolean }
    /** A divider, a note, or a message that came on schedule. */
    | { readonly kind: "event"; readonly scheduled: boolean }
    /** The person's message that PiP did not take yet: `actions.withdraw(key)` takes it back. */
    | { readonly kind: "waiting"; readonly note: string }
);

/**
 * How loud the person and the spoken reply are, as numbers from 0 to 1. It never has the sound, and it reads 0 once the
 * voice screen is gone.
 * @since 1.0.0
 * @experimental
 */
export interface VoiceLevels {
    /** `speech` is null when what speaks does not say how loud it is. */
    read(): Readonly<{ voice: number; speech: number | null }>;
    /** Runs `listener` when a level changes. Call what it returns to stop. */
    subscribe(listener: () => void): () => void;
}

/**
 * Portable split geometry only. The first leaf is the main session. Up to 8 leaves,
 * including up to 4 interactive sessions. The first child gets 0.2 to 0.8 of the space.
 * @since 1.0.0
 * @experimental
 */
export type PaneLayout =
    | { readonly mode: "session" | "reader" }
    | {
          readonly axis: "row" | "column";
          readonly ratio: number;
          readonly first: PaneLayout;
          readonly second: PaneLayout;
      };

/**
 * Public snapshots, actions and composable built-in parts for each view. Actions run for the current mount only.
 * @since 1.0.0
 * @experimental
 */
export type ViewMap = {
    workspace: ViewData<
        {
            route: "home" | "session" | "index" | "board" | "page";
            conversationId: number | null;
            wide: boolean;
            sidebar: "open" | "folded" | "none";
            panel: "files" | "browser" | "extension" | "people" | "peeks" | null;
            /** A request for one window from the standard workspace, or null for the whole layout. @since 1.0.0 @experimental */
            part: "Main" | "Sessions" | "Sidebar" | "Panel" | null;
            /** Available layers, including those under a board. No page payload or index parameters. */
            board: "running" | "subagents" | null;
            page: boolean;
            index: boolean;
            stray: boolean;
            /** This session has a message box. The mount selects the protected normal or PiP editor. */
            ready: boolean;
            tabs: boolean;
            touch: boolean;
            /** A navigation menu can take the open list's place. */
            menu: boolean;
            dock: "files" | "browser" | "extension" | null;
            people: boolean;
            peeks: boolean;
            tiles: boolean;
            peekWide: boolean;
            panelsBeside: boolean;
            /** Wide outer workspace: `{ panes: "interactive" }` keeps the list across routes. `{ panes: true }` requires a listed session. Reader mounts always require a listed primary session. */
            panes?: readonly ViewSession[];
            /** Interactive workspace: true inside a session mount. Draw the local session, never another split. */
            inPane?: boolean;
            /** Interactive workspace: this document's listed session, if shown. */
            session?: ViewSession | null;
            /** Interactive workspace: the listed destination of each live mount, keyed by its initial id. */
            paneRoutes?: Readonly<Partial<Record<number, number | null>>>;
            /** Interactive workspace: the chosen geometry, not the contents of the tab groups. */
            split?: PaneLayout | null;
            /**
             * The open sessions with a decision waiting (an approval, a question, a `ui` wait, a subagent or linked-session
             * approval), by id: how many. Absent until the host's Decisions surface lands (beta 5).
             * @since unreleased @experimental
             */
            waiting?: Readonly<Record<number, number>>;
            /** The open sessions whose waiting decisions this person can answer. @since unreleased @experimental */
            needsYou?: readonly number[];
        },
        {
            open(id: number): void;
            home(): void;
            toggleSidebar(): void;
            /** Find in this local, listed session. */
            find?(): void;
            /** Inside an interactive pane: return to the previous local route or the session list. */
            back?(): void;
            /** Focus a mounted interactive session by its initial id. */
            focusPane?(id: number): void;
            /** Save a validated arrangement, or reset it. Only in a wide outer workspace. */
            arrange?(layout: PaneLayout | null): void;
        },
        | "Main"
        | "Navigation"
        | "Sessions"
        | "Sidebar"
        | "Panel"
        | "List"
        | "Menu"
        | "Resize"
        | "LeftWidgets"
        | "RightWidgets"
        | "Running"
        | "Subagents"
        | "Page"
        | "Index"
        | "NotFound"
        | "Home"
        | "Tabs"
        | "Topbar"
        | "Notices"
        | "Worktrees"
        | "Links"
        | "PeekStrip"
        | "Transcript"
        | "Composer"
        | "PeekColumn"
        | "People"
        | "Dock"
        | `pane:${number}`
        | `session:${number}`
    > & {
        readonly parts: {
            /**
             * Where the host draws its Decisions surface in this view (beta 5). The view never draws or holds the
             * decisions itself. Absent until the surface lands.
             * @since unreleased @experimental
             */
            readonly DecisionsAnchor?: FunctionComponent;
        };
    };
    sessions: ViewData<
        {
            sessions: readonly ViewSession[];
            activeId: number | null;
            loaded: boolean;
            location: "sidebar" | "drawer" | "home";
            query: string;
            /** The part of the list that shows, as `show` set it. Null until then. */
            tab: string | null;
            /** What `keep` kept, also after another module, or a new version, takes the list over. */
            kept: Readonly<Record<string, unknown>>;
        },
        {
            open(id: number): void;
            openMenu(id: number): void;
            search(text: string): void;
            newSession?(): void;
            show(tab: string | null): void;
            /** Keeps plain data, up to 20 kB, while the list is closed. */
            keep(patch: Record<string, unknown>): void;
            /** Finds the search's words in the open session. */
            find?(): void;
        },
        "Header" | "Search" | "Tabs" | "List"
    >;
    navigation: ViewData<
        {
            location: "rail" | "bar";
            /** It lies in a row: a phone's bar, or a wide rail in a column of the person's own workspace. */
            across: boolean;
            folded: boolean;
            active: string | null;
            /** A request for one part of the standard navigation, or null for its complete frame. */
            part:
                "Items" | "Sessions" | "Activity" | "Assistant" | "Tools" | "Pins" | "Tiles" | null;
            conversationId: number | null;
            activeId: number | null;
            shortcuts: readonly Readonly<{
                id: number;
                title: string;
                busy: boolean;
                waiting: boolean;
                failed: boolean;
                background: boolean;
                unread: boolean;
            }>[];
            /** All visible slot identities in saved order. A pin also has a component in parts by its id. */
            entries: readonly Readonly<{
                id: string;
                label: string;
                pin: boolean;
                badge?: string;
                active?: boolean;
            }>[];
            root: "account" | "activity" | "tools" | null;
            sheetPin: string | null;
            board: "running" | "subagents" | null;
            page: boolean;
            panel: boolean;
            drawer: boolean;
            listOver: boolean;
            touchWide: boolean;
            steer: boolean;
            assistant: boolean;
            pipBusy: boolean;
            pipUnread: boolean;
            newHint: string;
            sidebarHint: string;
            reducedMotion: boolean;
            density: string;
            agents: Readonly<{
                working: number;
                waiting: number;
                failed: number;
                dealt: number;
                stopped: number;
                done: number;
            }>;
            needsYou: number;
            working: number;
            waiting: number;
            items: readonly Readonly<{
                id: string;
                label: string;
                badge: string;
                active: boolean;
            }>[];
        },
        {
            open(itemId: string): void;
            home(): void;
            session(id: number): void;
            newSession?(): void;
            hold(event: PointerEvent): void;
        },
        | "Items"
        | "Sessions"
        | "Activity"
        | "Tools"
        | "Assistant"
        | "Pins"
        | "Tiles"
        | "Avatar"
        | "Account"
        | `core:${string}`
        | `ext:${string}`
        | `widget:${string}`
    >;
    topbar: ViewData<
        {
            conversationId: number;
            title: string;
            /** The title as announced by the real menu target, including Strict lead where applicable. */
            heading: string;
            ready: boolean;
            folder: string | null;
            branch: string | null;
            worktree: boolean;
            color: string;
            state: ViewSession["state"];
            stateLabel: string;
            failureSeen: boolean;
            subagent: boolean;
            subagentOf: number | null;
            parentTitle: string | null;
            model: string;
            shortModel: string;
            wide: boolean;
            touch: boolean;
            /** Movable controls here, in saved order. Mount parts[id] for an id in this list. */
            items: readonly (`core:${string}` | `ext:${string}`)[];
            /** Counts of subagents at work, including those waiting, and those waiting. */
            busy: number;
            waiting: number;
            artifacts: number;
            findOpen: boolean;
            findHint: string;
        },
        {
            menu(): void;
            find(): void;
            model(): void;
            parent(): void;
            worktree(): void;
            artifacts(): void;
            subagents(): void;
            /** Report the extension buttons without room, after measuring the row. */
            overflow(ids: readonly string[]): void;
        },
        | "Title"
        | "Items"
        | "Open"
        | "Worktree"
        | "Label"
        | "Linked"
        | "Jump"
        | `core:${string}`
        | `ext:${string}`
    >;
    home: ViewData<
        { sessions: readonly ViewSession[]; loaded: boolean; wide: boolean; user: string | null },
        {
            open(id: number): void;
            openMenu(id: number): void;
            newSession?(): void;
            launcher(): void;
        },
        "Welcome" | "Sessions" | "Shortcuts" | "List"
    >;
    conversation: ViewData<
        {
            conversationId: number;
            title: string;
            busy: boolean;
            hasEarlier: boolean;
            /** Only with web.client(..., { transcript: true }) and this person's informed local choice. */
            transcript?: TranscriptReader;
            rows: readonly Readonly<{
                key: string;
                id: string | null;
                role: "user" | "assistant";
                text: string;
                at: number | null;
            }>[];
            /** A request for one piece of the installed page, or null for all of it. */
            part: "Start" | "Body" | "Empty" | "Transcript" | null;
            /** Every row that shows, in order. Mount parts[key] for each. */
            items: readonly TranscriptRow[];
            /** What was said before the context began again, once the person asked for it. */
            history: Readonly<{
                items: readonly TranscriptRow[];
                /** There is more before it. */
                older: boolean;
                /** Later messages between it and the rows of now are left out, around the entry `around`. */
                gap: boolean;
                around: string | null;
            }> | null;
            /** Earlier messages that are on their way: of this context, or from before it. */
            loading: "rows" | "history" | null;
            /** New rows of this draw come while the person watches, so they can move in. */
            arriving: boolean;
            /** For a session with nothing in it. `place` is a display name, never a path. */
            empty: Readonly<{ place: string | null; mention: boolean }> | null;
            /** `id` is null when the person cannot open that session. */
            forkedFrom: Readonly<{ id: number | null; title: string | null }> | null;
        },
        {
            open(id: string): void;
            bottom(): void;
            /** Show earlier messages, and keep the reader's place. */
            earlier(): void;
            /** Leave the history for the current context. */
            current(): void;
            /** Open the session that this one was forked from. */
            source(): void;
        },
        /** `Where` is the folder's path under an empty session's name. The rest are the row mounts, by key. */
        "Empty" | "Transcript" | "Where" | (string & {})
    >;
    message: ViewData<
        {
            conversationId: number;
            id: string;
            text: string;
            at: number | null;
            author: string | null;
            mine: boolean;
            attached: boolean;
            /** A request for one piece of the installed message, or null for all of it. */
            part: "Header" | "Body" | null;
            /** You, another person, or no one whom the app knows. */
            from: "me" | "person" | "other";
            /** The time as the app says it. */
            time: string | null;
            /** The author's color, as a CSS value; their initials; and the address of their picture. */
            color: string;
            initials: string | null;
            picture: string | null;
            /** What a module calls this kind of input. */
            label: string | null;
            /** What sent it for a person. `text` is then empty: its words show only in `parts.Words`. */
            via: string | null;
            /** The skill that it runs. `text` begins with it, and `parts.Skill` opens it. */
            skill: string | null;
            multiline: boolean;
        },
        {
            open(): void;
            /** Open a file or a widget that the text names. Anything else does nothing. */
            file(path: string): void;
            widget(id: string): void;
        },
        "Header" | "Body" | "Words" | "Skill" | "Files"
    >;
    turn: ViewData<
        {
            conversationId: number;
            key: string;
            id: string | null;
            text: string;
            at: number | null;
            streaming: boolean;
            latest: boolean;
            end: boolean;
            /** A request for one piece of the installed answer, or null for all of it. */
            part: "Text" | "Actions" | null;
            /** The same words, block by block. A growing one is still being written. */
            blocks: readonly Readonly<{ key: string; text: string; growing: boolean }>[];
            /** The actions under a finished answer, in the person's order. Mount parts[id] for each. */
            items: readonly (`core:${string}` | `ext:${string}`)[];
            /** `label` names who gave it. */
            reactions: readonly Readonly<{
                emoji: string;
                count: number;
                mine: boolean;
                label: string;
            }>[];
            /** The choice of reactions is open. */
            picking: boolean;
        },
        {
            open(): void;
            /** Give one of the app's reactions, or take it back. */
            react(emoji: string): void;
        },
        "Text" | "Actions" | `core:${string}` | `ext:${string}`
    >;
    activity: ViewData<
        {
            conversationId: number;
            key: string;
            summary: string;
            live: boolean;
            thinking: boolean;
            open: boolean;
            count: number;
            failed: number;
            start: number | null;
            end: number | null;
            steps: readonly Readonly<{
                key: string;
                id: string | null;
                kind: "tool" | "thinking";
                tool: string | null;
                label: string;
                subject: string | null;
                /** Open, settled file steps only. Group by key within this window. Draw parts[file.label] once. */
                file?: Readonly<{ key: string; label: string }>;
                state: "running" | "done" | "error";
            }>[];
            /** A request for one piece of the installed group, or null for all of it. */
            part: "Header" | "Timeline" | null;
            /**
             * The steps that show, in order: none while it is folded. Mount parts[name] for each. A thought alone in
             * its group has only its words there. A step that waits, or was denied or stopped, is not in `steps`.
             */
            items: readonly string[];
            /** How many older steps `earlier()` would show before them. */
            hidden: number;
            /** The person opened it just now, so it can unroll. */
            opening: boolean;
            /** One finished or failed edit, or several steps. */
            symbol: "edit" | "steps" | null;
            /** The lines that a single finished edit added and removed. */
            changes: Readonly<{ added: number; removed: number }> | null;
        },
        {
            toggle(): void;
            open(stepId: string): void;
            /** Show the older steps of the group too. */
            earlier(): void;
        },
        /** `Summary` has the app's own words for the group; `Badge` its lessons that wait, when they stay folded. */
        "Header" | "Timeline" | "Skills" | "Lessons" | "Summary" | "Badge" | (string & {})
    >;
    composer: ViewData<
        {
            conversationId: number;
            busy: boolean;
            filled: boolean;
            sending: boolean;
            narrow: boolean;
            model: string;
            thinking: string | null;
        },
        { focus(): void; insert(text: string): void; chooseModel(): void },
        "Editor" | "Footer" | "Delivery" | "Items" | "More" | "Model" | "Attach" | "Plan" | "Places"
    >;
    /**
     * The inside of PiP's panel. The app keeps the window, its size, focus, and Back. Mount `Box` (the message box, drawn
     * by the point `core:pip-box`) and `Question` (the app asks before a fresh start): both are required.
     */
    pip: ViewData<
        {
            conversationId: number | null;
            ready: boolean;
            busy: boolean;
            compacting: boolean;
            state: "loading" | "waiting" | "compacting" | "working" | "idle";
            /** The state in words; empty when idle. */
            status: string;
            model: string;
            hasModel: boolean;
            thinking: string | null;
            context: Readonly<{
                percent: number;
                estimated: boolean;
                level: "" | "warn" | "err";
                title: string;
            }> | null;
            user: string;
            /** It is a sheet from the bottom edge, as on a phone. */
            narrow: boolean;
            /** `Question` is open. */
            asking: boolean;
            /** Nothing was said since the last fresh start. */
            empty: boolean;
            rows: readonly PipRow[];
            suggestions: readonly Readonly<{ id: string; text: string; available: boolean }>[];
            /** What its actions would do now. */
            can: Readonly<{
                chooseModel: boolean;
                compact: boolean;
                fresh: boolean;
                expand: boolean;
            }>;
        },
        {
            close(): void;
            /** Open the whole conversation in the session's place. */
            expand(): void;
            chooseModel(): void;
            compact(): void;
            /** Ask, in `Question`, whether to start fresh. */
            fresh(): void;
            /** Send a suggestion, or put one that ends in "…" in the box. */
            suggest(id: string): void;
            withdraw(key: string): void;
        },
        "Box" | "Question" | `files:${string}`
    >;
    /**
     * Assistant mode's screen, inside the app's full-screen dialog. Every part is required, in every phase: each one draws
     * only when it has something to do. The app keeps the microphone, its gestures, the shortcut, and sending.
     */
    assistant: ViewData<
        {
            phase:
                | "no-hush"
                | "ready"
                | "listening"
                | "transcribing"
                | "thinking"
                | "speaking"
                | "done"
                | "error";
            /** The phase, with `answering` once words come, and `exit` as the screen goes. */
            state: string;
            leaving: boolean;
            /** There is something to read. */
            reading: boolean;
            /** How it listens: started by a tap, or for as long as it is held. */
            listening: "tap" | "hold" | null;
            /** Another number for each question. */
            turn: number;
            /** The person's words: settled ones, and those that can still change. */
            question: Readonly<{ settled: string; interim: string }>;
            /** Markdown. */
            answer: string;
            streaming: boolean;
            /** What PiP does now, and what it did. */
            activity: string;
            did: string;
            stopped: boolean;
            /** What to say when there is no local dictation. */
            notice: string | null;
            error: string | null;
            /** The tool whose call waits for approval. `Approval` leads to it. */
            approval: string | null;
            conversationId: number | null;
            /** The person's shortcut, key by key. */
            keys: readonly string[];
            levels: VoiceLevels;
            can: Readonly<{ replay: boolean; openPip: boolean }>;
        },
        {
            close(): void;
            openPip(): void;
            /** Speak the last answer again. */
            replay(): void;
        },
        "Close" | "Setup" | "Retry" | "Approval" | "Mic" | "Stop"
    >;
    /** The bar over the message box, while this session's workers or subagents run or need a person. */
    work: ViewData<
        {
            open: boolean;
            /** This person can stop and answer. */
            steer: boolean;
            owner: boolean;
            /** Why the reports of this session's subagents or workers wait, or null. */
            held: string | null;
            /** What the workers spent, in dollars. */
            spend: number;
            items: readonly WorkItem[];
            /** The row whose Stop is asked about: draw `parts.Question` there. */
            asking: Readonly<{ key: string; closing: boolean }> | null;
        },
        {
            toggle(): void;
            open(key: string): void;
            /** The session of the card that a worker waits on. */
            card(key: string): void;
            /** Ask before it stops. */
            stop(key: string): void;
            dismiss(key: string): void;
            board(): void;
            raise(): void;
            clear(): void;
        },
        /** `call:<key>` has the words of a call that waits, `answer:<key>` its Deny and Allow. */
        "Question" | `call:${string}` | `answer:${string}` | `stop:${string}`
    >;
    /** A session's lead, and the sessions it leads, over its transcript. */
    links: ViewData<
        {
            conversationId: number;
            lead: Readonly<{ id: number; title: string; unread: boolean }> | null;
            /** How many it leads; 0 when all are in the archive, null when it leads none. */
            linked: number | null;
            waiting: number;
            failed: number;
        },
        { lead(): void; browse(event?: Event): void },
        never
    >;
    /** The board of what runs in every session, and the schedules. */
    running: ViewData<
        {
            phone: boolean;
            /** Nothing lies over the board, so its keys are its own. */
            active: boolean;
            steer: boolean;
            loaded: boolean;
            /** What to tell the person when it did not load or update. */
            problem: string | null;
            error: string | null;
            /** When the last answer came, on this device's clock. */
            answeredAt: number | null;
            /** The server's clock less this device's, in milliseconds. */
            offset: number;
            summary: string;
            tasks: number;
            rows: readonly RunningRow[];
            /** Every schedule, the soonest first. */
            schedules: readonly RunningSchedule[];
            /** What is asked about: draw `parts.Question` there. */
            asking: Readonly<{
                kind: "run" | "task" | "schedule";
                session: number;
                task: string | null;
                schedule: string | null;
                closing: boolean;
            }> | null;
        },
        {
            close(): void;
            refresh(): void;
            open(id: number): void;
            /** The call or question that a session waits on. Give the tap, so the focus can come back. */
            review(id: number, event?: Event): void;
            card(id: number): void;
            log(id: number, taskId: string): void;
            /** `stop`, `stopTask` and `remove` ask first. */
            stop(id: number): void;
            stopTask(id: number, taskId: string): void;
            pause(key: string): void;
            remove(key: string): void;
        },
        "Question" | `stop:${number}`
    >;
    /** The board of the subagents in every session. */
    subagents: ViewData<
        {
            phone: boolean;
            active: boolean;
            steer: boolean;
            loaded: boolean;
            /** The subagent to begin at. */
            focus: number | null;
            sessions: readonly Readonly<{
                id: number;
                title: string;
                color: string;
                /** Also those that the board leaves out. */
                counts: Readonly<
                    Record<"waiting" | "failed" | "working" | "stopped" | "done", number>
                >;
                agents: readonly (SubagentFacts & Readonly<{ session: number }>)[];
            }>[];
        },
        {
            close(): void;
            open(id: number): void;
            openSession(id: number): void;
            stop(id: number): void;
            dismiss(id: number): void;
        },
        never
    >;
    /** Other sessions beside the open one: a column, or a strip under the top bar. */
    peeks: ViewData<
        {
            form: "column" | "strip";
            steer: boolean;
            /** The keys that hide the tiles. */
            hideKey: string | null;
            tiles: readonly PeekFacts[];
        },
        {
            /** A tile's session, or a subagent in one. */
            open(id: number): void;
            /** Mark a finished session as seen. */
            seen(id: number): void;
            /** The subagents board, at this one. */
            board(id: number): void;
            hide(): void;
        },
        /** `call:<id>` has the words of a call that waits, `answer:<id>` its Deny and Allow. */
        `call:${string}` | `answer:${string}`
    >;
};

type TranscriptStep<Model, Actions, Parts extends string> = {
    readonly model: Readonly<Model>;
    readonly actions: Readonly<Actions>;
    readonly parts: Readonly<Partial<Record<Parts, FunctionComponent>>>;
};

type ShownTool = {
    conversationId: number;
    id: string;
    tool: string;
    state: "running" | "done" | "error";
    open: boolean;
};

/**
 * `pocket.contribute<TranscriptTool>("pocket-transcript.tool", ...)`. No input or output without informed selection.
 * @since 1.0.0
 * @experimental
 */
export type TranscriptTool = TranscriptStep<
    ShownTool & {
        /** Only for this call in a locally chosen card with transcript access. */
        transcript?: TranscriptCall;
        opening: boolean;
        /** The group already names a single edit. */
        compact: boolean;
        part: "Header" | "Body" | null;
        tone: string;
        changes: Readonly<{ added: number; removed: number }> | null;
    },
    { toggle(): void; open(): void },
    | "Header"
    | "Body"
    | "Extras"
    | "Raw"
    | "Label"
    | "Subject"
    | "Outcome"
    | "Beside"
    | "OpenFile"
    | "CopyInput"
    | "CopyOutput"
    | "Images"
    | "Content"
    | "Diff"
    | "Edits"
    | "Command"
    | "Arguments"
    | "Note"
    | "Calls"
    | "Sources"
    | "Output"
    | "Load"
    | "Result"
>;

/**
 * `pocket.contribute<TranscriptThought>("pocket-transcript.thought", ...)`. Words mount only while open.
 * @since 1.0.0
 * @experimental
 */
export type TranscriptThought = TranscriptStep<
    {
        conversationId: number;
        part: "Step" | "Lone" | "Live";
        label: string;
        streaming: boolean;
        open: boolean;
        opening: boolean;
    },
    { toggle?(): void },
    "Label" | "Words"
>;

/**
 * `pocket.contribute<TranscriptExtra>("pocket-transcript.step-extra", ...)`. Optional data selects a display or panel.
 * `data: { needs: "File" }` gives a successful edit or write a press-only `actions.open()`, not its path.
 * @since 1.0.0
 * @experimental
 */
export type TranscriptExtra = TranscriptStep<
    ShownTool & { start?: boolean },
    { open?(): void },
    "Agent" | "Images" | "Run" | "Artifact" | "Preview" | "Address"
>;

/**
 * The read-only conversation of another visible session. Use `pocket.contribute<WorkspacePane>("pocket-workspace.pane", …)`.
 * `open()` makes it the active route. Only that route owns the editor, reviews and Stop.
 * @since 1.0.0
 * @experimental
 */
export type WorkspacePane = ViewData<
    {
        conversationId: number;
        session: ViewSession;
        rows: ViewMap["conversation"]["model"]["rows"];
        status: "loading" | "ready" | "missing" | "earlier" | "retry";
        busy: boolean;
        hasEarlier: boolean;
    },
    { open(): void; earlier(): void },
    never
>;

/**
 * The body of a page, sheet, or panel that is there: `pocket.contribute<ScreenBody>("screen:session-tags:sheet:edit", …)`.
 * Draw `BuiltIn` once. The frame, its title, and Back stay the app's.
 * @since 1.0.0
 * @experimental
 */
export type ScreenBody<Model = unknown, Actions = unknown, Parts extends string = never> = ViewData<
    {
        module: string;
        kind: "page" | "sheet" | "panel";
        id: string;
        title: string;
        conversationId: number | null;
        /** A sheet that opened for sessions. */
        sessions?: readonly number[];
        /** A panel: beside the conversation, and on its way out. */
        beside?: boolean;
        leaving?: boolean;
    } & Model,
    { close(): void } & Actions,
    Parts
> & {
    /** On a screen with rows. @since 1.0.0 @experimental */
    readonly RowName?: RowName;
};

/**
 * Says 1 public row, in the words that the row itself shows: `h(RowName, { row: model.activeId })`. The app paints them
 * for the person. Your module does not get them: not in a prop, a node, or the text of an element. 2 rows with the same
 * name also show what else tells them apart, such as the provider of a model. A row that is gone, or null, shows nothing.
 * An action from a button with a name in it works only for the row that it names.
 * @since 1.0.0
 * @experimental
 */
export type RowName = FunctionComponent<{
    /** The `id` of a row in `model`. Without it, the row that the layer is beside. */
    row?: string | null;
}>;

/**
 * What a layer's component gets: the `model` and `actions` of the screen that it is on now, as a view of that screen
 * does. Never the body, a part of it, or another layer. Actions work on a press in the layer.
 * @since 1.0.0
 * @experimental
 */
export type LayerProps<S = ScreenBody> = S extends { model: infer Model; actions: infer Actions }
    ? {
          readonly model: Model;
          readonly actions: Actions;
          /** The `pocket` of the module that the layer is from. */
          readonly pocket: Pocket;
          /** The screen, as `screens` names it. */
          readonly slot: string;
          /** With `place: "row"`, the row that this one is beside, as `model` has it. */
          readonly row?: LayerRow<Model>;
          /** On a screen with rows. */
          readonly RowName?: RowName;
          /** With `draftVersion`: keeps unsaved work in this layer, and beside this row, through a new version. */
          readonly useDraft?: PageProps["useDraft"];
      }
    : never;

/** A row of the lists in `Model`. */
type LayerRow<Model> = [ListRow<Model>] extends [never]
    ? { readonly id: string; readonly position: number }
    : ListRow<Model>;
type ListRow<Model> = {
    [K in keyof Model]: Model[K] extends readonly (infer Row)[]
        ? Row extends { readonly id: string; readonly position: number }
            ? Row
            : never
        : never;
}[keyof Model];

/**
 * An addition beside the body or the rows of existing screens, for `pocket.layer`.
 * @since 1.0.0
 * @experimental
 */
export interface LayerSpec<S = ScreenBody> {
    /** One of the module's own. A contribution of the module cannot have it too. */
    id: string;
    title: string;
    /** The screens by their full names, such as `screen:core:sheet:find`. No pattern. */
    screens: readonly string[];
    /**
     * Where it draws: `above` the body, `below` it, or once beside each `row` that the person sees. `above` without it. A
     * screen with no rows does not take `row`.
     */
    place?: "above" | "below" | "row";
    /**
     * By screen, the version of its `ScreenContract` that this layer is for. Without it, only the plain model, which has
     * no rows.
     */
    contracts?: Readonly<Record<string, number>>;
    /**
     * A stable id for the shape of its unsaved work. Gives it `useDraft`. Change this id if old drafts no longer fit.
     */
    draftVersion?: string;
    component: ComponentType<LayerProps<S>>;
}

/**
 * A kind of value in a `ScreenContract`: `{ one }` is one of those words, and `{ row }` the id of a row that the list of
 * that name in the model has now.
 * @since 1.0.0
 * @experimental
 */
export type ScreenValue =
    "text" | "flag" | "number" | { readonly one: readonly string[] } | { readonly row: string };

/**
 * What a module publishes of its own page, sheet or panel, for `pocket.contribute` and `pocket.layer` of others. Plain
 * data that never changes for a version. Publish only what each person who can open the screen may give to an add-on.
 * @since 1.0.0
 * @experimental
 */
export interface ScreenContract {
    /** A whole number from 1. A change that breaks add-ons needs a new one. */
    readonly version: number;
    /** The versions before it that still fit: their fields, actions and parts are all still there. */
    readonly accepts?: readonly number[];
    /** Public facts. A list has rows, and the app adds `id` and `position` to each. A `{ row }` can also be null. */
    readonly model?: Readonly<
        Record<string, ScreenValue | { readonly list: Readonly<Record<string, ScreenValue>> }>
    >;
    /** What each action takes, in order: `[]` for nothing. */
    readonly actions?: Readonly<Record<string, readonly ScreenValue[]>>;
    /** Pieces that the module draws: `"Field"`, or `"task:<tasks>"` for each row of the list `tasks`. */
    readonly parts?: readonly string[];
    /**
     * The parts that a view must draw when it leaves `BuiltIn` out, as `parts` has them. `"task:<tasks>"` is that part of
     * each row there is now. Without it `["BuiltIn"]`: a view keeps the body.
     */
    readonly required?: readonly string[];
    /**
     * The list of the model whose rows are the screen's own. Layers with `place: "row"` go beside each: in the module's
     * own body at `screen.Row` ({@link ScreenHere}), and in a view with the first part of `parts` that is for this list.
     */
    readonly rows?: string;
}

/**
 * What the module's `use` returns at each draw. Leave out an action or a part that there is not now. Anything else in it
 * is for the module's own component alone.
 * @since 1.0.0
 * @experimental
 */
export interface ScreenData {
    /** Exactly the declared fields. One more, also in a row, and nothing goes out. */
    model?: object;
    /** They run as the module, for a press in an add-on. Check there again what the person may do now. */
    actions?: Readonly<Record<string, ((...args: never[]) => unknown) | null | undefined>>;
    parts?: Readonly<Record<string, ((id: string) => ComponentChildren) | null | undefined>>;
    /**
     * The words that a row of `rows` shows. The app draws them for the person, as `RowName` of the add-ons. No add-on
     * gets them. Without it, there is no `RowName` on this screen.
     */
    name?(id: string): string;
}

/**
 * The `screen` that the component of a page, sheet or panel gets: all that `use` returned, and `Row`. Its parts are
 * your functions as they are: call them, `screen.parts.Field()`.
 * @since 1.0.0
 * @experimental
 */
export interface ScreenHere extends ScreenData {
    /**
     * Goes around 1 row of `rows` in your own body: `h(screen.Row, { key: id, id }, yours)`. What others add beside that
     * row stands there. It adds no element. A list drawn without it takes nothing beside its rows.
     */
    readonly Row: FunctionComponent<{ id: string; children?: ComponentChildren }>;
}

/**
 * The `screen` of a page, sheet or panel: its contract, and `use`, a hook that gives what is there now. The app runs it
 * above the body, so its state stays when a view of another module comes, fails or goes.
 * @since 1.0.0
 * @experimental
 */
export type ScreenSpec<P extends object = PageProps> = ScreenContract & {
    use(props: P): ScreenData;
};

type ScreenValueOf<T> = T extends "text"
    ? string
    : T extends "flag"
      ? boolean
      : T extends "number"
        ? number
        : T extends { readonly one: readonly (infer Word)[] }
          ? Word
          : T extends { readonly row: string }
            ? string | null
            : T extends { readonly list: infer Fields }
              ? readonly CoreScreenRow<{ readonly [K in keyof Fields]: ScreenValueOf<Fields[K]> }>[]
              : never;
type ScreenArgs<Takes extends readonly unknown[]> = {
    -readonly [I in keyof Takes]: NonNullable<ScreenValueOf<Takes[I]>>;
};
type ScreenPart<Name> = Name extends `${infer Part}:<${string}>` ? `${Part}:${string}` : Name;

/**
 * The props of a view or a layer for a contract, from the contract itself: `ScreenOf<typeof tasks>`, where `tasks` was
 * declared `as const`. An action that is not there now is missing.
 * @since 1.0.0
 * @experimental
 */
export type ScreenOf<C extends ScreenContract> = ScreenBody<
    { readonly [K in keyof C["model"]]: ScreenValueOf<C["model"][K]> },
    {
        readonly [K in keyof C["actions"]]?: C["actions"][K] extends readonly unknown[]
            ? (...args: ScreenArgs<C["actions"][K]>) => void
            : never;
    },
    C["parts"] extends readonly (infer Name)[] ? Extract<ScreenPart<Name>, string> : never
>;

/**
 * The launcher: `pocket.contribute<LauncherScreen>("screen:core:panel:launcher", …)`. Render `BuiltIn` or each
 * `parts["result:" + id]` once. An id is opaque and valid only while its result shows in this opening.
 * @since 1.0.0
 * @experimental
 */
export type LauncherScreen = ScreenBody<
    {
        /** Null when the keyboard is on a command that stays outside the view. */
        activeId: string | null;
        results: readonly {
            readonly id: string;
            readonly kind: "session" | "widget" | "action" | "theme";
            readonly position: number;
        }[];
    },
    { choose(id: string): void; clear(): void },
    `result:${string}`
>;

/**
 * A host open or a drop-in screen with a listed, static, payload-free launcher opener. Use the
 * screen's id, not its launcher's id. `core:widgets` is the library, not Next widget.
 * @since 1.0.0
 * @experimental
 */
export type OpenCommand =
    | "core:find"
    | "core:artifacts"
    | "core:all-artifacts"
    | "core:widgets"
    | "core:background"
    | "core:schedules"
    | `screen:${string}:${"page" | "sheet" | "panel"}:${string}`;

/**
 * The owner's command destinations, independent of the launcher view. Contribute `data` only:
 * `pocket.contribute<object, CommandBindings>("screen:core:panel:launcher", { id, title, data })`.
 * The first match wins. Both commands must be available. The host shows both names and opens only `to`.
 * @since 1.0.0
 * @experimental
 */
export interface CommandBindings<Piece extends string = string> {
    /** 1 to 32 entries. Omit a condition to match either layout, either context, or all labelled surfaces. */
    bindings: readonly {
        from: OpenCommand;
        /** For a deeper destination, give the exact public name declared by that page in `commandPieces`. */
        to: OpenCommand | { page: `screen:${string}:page:${string}`; piece: Piece };
        when?: {
            layout?: "phone" | "wide";
            context?: "home" | "session";
            surface?: "launcher" | "menu" | "places" | "tools" | "activity";
        };
    }[];
}

/**
 * The matches of Find: `pocket.contribute<FindScreen>("screen:core:sheet:find", …)`. Draw `BuiltIn`, or each
 * `parts["result:" + id]` once. No words of the conversation or the search are in it. A different module can
 * supply the matching rule. The app keeps its switches and gives this view only the usual results.
 * @since 1.0.0
 * @experimental
 */
export type FindScreen = ScreenBody<
    {
        /** The result that the keyboard is on. */
        activeId: string | null;
        results: readonly {
            readonly id: string;
            readonly role: "user" | "assistant" | "other";
            readonly position: number;
        }[];
    },
    { jump(id: string): void; clear(): void },
    `result:${string}`
>;

/**
 * How Find decides what matches, as plain data that the app runs. `text` and `speaker` look for what was typed in an
 * entry's text or in the name of who it is from: any part, the start of a word, or whole words. Capital letters count
 * only with `case: "exact"`. `every` and `some` ask a rule of each word typed, and `"2 words"` in quotes count as one.
 * `prefix` asks `then` of what comes after it, or `else` without it. `when` asks `then` while the switch with that id
 * ({@link FindToggle}) is on, or `else`. The app's own Find is `{ text: "part" }`.
 * @since 1.0.0
 * @experimental
 */
export type FindMatch =
    | { text: "part" | "start" | "word"; case?: "ignore" | "exact" }
    | { speaker: "part" | "start" | "word"; case?: "ignore" | "exact" }
    | { role: "user" | "assistant" | "other" }
    | { every: FindMatch }
    | { some: FindMatch }
    | { all: readonly FindMatch[] }
    | { any: readonly FindMatch[] }
    | { not: FindMatch }
    | { prefix: string; then: FindMatch; else: FindMatch }
    | { when: string; then: FindMatch; else: FindMatch };

/**
 * A switch that the app draws under the search field, for a rule that asks `when` it is on.
 * @since 1.0.0
 * @experimental
 */
export interface FindToggle {
    /** Small letters, digits and `-`. */
    id: string;
    /** What the switch says: up to 24 characters. */
    label: string;
    /** How it starts. Off without this. */
    default?: boolean;
}

/**
 * Another way for Find to match, with no component or callback:
 * `pocket.contribute<object, FindRule>("screen:core:sheet:find", { id, title, data: { match } })`. The app runs the
 * rule and draws its switches. A different module can lay out the results. This rule hears nothing of them.
 * @since 1.0.0
 * @experimental
 */
export interface FindRule {
    match: FindMatch | { toggles: readonly FindToggle[]; rule: FindMatch };
}

/**
 * A row of a session's menu, as data. `intent` says what the app does, and `after` what follows once that worked. The
 * `id` is the intent, or `<intent>:<name>` for a second row of one. A row of the app or of another module (`share`,
 * `select`, `extension:…`) has only its `id`.
 * @since 1.0.0
 * @experimental
 */
export type SessionMenuRow =
    | {
          intent: "archive";
          id?: string;
          label?: string;
          /** Where to go when the open session was archived. One of `attentionCandidates`, or Home. */
          after?: { open?: "home" | { sessionId: number } };
      }
    | {
          intent: "fork" | "new-here";
          id?: string;
          label?: string;
          /** Pin the new session, and open it or stay. */
          after?: { pin?: "end" | "top"; open?: "created" | "stay" };
      }
    | {
          intent:
              | "open-tab"
              | "copy-link"
              | "copy-folder"
              | "rename"
              | "pin"
              | "unpin"
              | "pin-first"
              | "pin-last"
              | "mark-read"
              | "mark-unread"
              | "unarchive";
          id?: string;
          label?: string;
          after?: never;
      }
    | { id: string; intent?: never };

/**
 * A group of rows of a session's menu. Its title shows in the sheet on a phone.
 * @since 1.0.0
 * @experimental
 */
export interface SessionMenuGroup {
    readonly title?: string | null;
    readonly items: readonly (SessionMenuRow | false | null | undefined)[];
}

/**
 * What a behavior of a session's menu gets. Frozen, and with no title, folder or words of a session.
 * @since 1.0.0
 * @experimental
 */
export interface SessionMenuInput {
    readonly session: Readonly<{
        id: number;
        archived: boolean;
        pinned: boolean;
        pinFirst: boolean;
        pinLast: boolean;
        /** Marked, finished and not seen, or with unread chat. */
        unread: boolean;
        busy: boolean;
        waiting: boolean;
        /** It, its subagents, or its commands work. */
        active: boolean;
        /** Its worktree was released: read-only. */
        released: boolean;
    }>;
    /** The session that this tab shows. */
    readonly openSessionId: number | null;
    readonly canSteer: boolean;
    readonly canStart: boolean;
    readonly collab: boolean;
    /** How many sessions are selected in the list that opened the menu. 0 where no list did. */
    readonly selectedCount: number;
    /** Every other session that wants the person, newest first: it waits, failed, or has something not seen. */
    readonly attentionCandidates: readonly Readonly<{
        id: number;
        waiting: boolean;
        busy: boolean;
        unread: boolean;
    }>[];
    /** The app's own menu for this session and person now. It cannot be changed: make a new list from it. */
    readonly stock: readonly SessionMenuGroup[];
}

/**
 * What a session's menu does, apart from who draws it: `pocket.contribute("screen:core:sheet:session", { id, title,
 * behavior })`. `behavior` returns the rows at once, and is called as the menu draws. The open session's title, the
 * launcher and `/new` do what it says too. Only an owner's runs.
 * @since 1.0.0
 * @experimental
 */
export interface SessionMenuBehavior {
    id: string;
    title: string;
    behavior(input: SessionMenuInput): readonly SessionMenuGroup[];
}

/**
 * The folder picker: `pocket.contribute<FolderScreen>("screen:core:sheet:folder", …)`. Draw `BuiltIn`, or its 3 parts
 * once each. No path is in it.
 * @since 1.0.0
 * @experimental
 */
export type FolderScreen = ScreenBody<
    {
        /** The folders listed now. An id is for this listing alone. */
        entries: readonly { readonly id: string; readonly position: number }[];
        /** The chosen folder, or the one listed. */
        targetId: string | null;
        canOpen: boolean;
        canGoUp: boolean;
        canFavorite: boolean;
        starred: boolean;
    },
    {
        open(id: string): void;
        enter(id: string): void;
        up(): void;
        toggleFavorite(id: string): void;
    },
    "Places" | "Entries" | "Footer"
>;

/**
 * A session's model picker: `pocket.contribute<ModelScreen>("screen:core:sheet:model", …)`. Draw `BuiltIn`, or each
 * `parts["model:" + id]` once.
 * @since 1.0.0
 * @experimental
 */
export type ModelScreen = ScreenBody<
    {
        activeId: string | null;
        models: readonly {
            readonly id: string;
            readonly position: number;
            readonly current: boolean;
            readonly favorite: boolean;
            /** The thinking levels that `choose` takes. */
            readonly levels: readonly string[];
        }[];
    },
    { choose(id: string, thinking?: string): void; toggleFavorite(id: string): void },
    `model:${string}`
>;

type CoreScreenRow<Fields> = Readonly<{ id: string; position: number } & Fields>;
type SectionedScreen<Names extends string> = ScreenBody<
    { sections: readonly CoreScreenRow<{ id: Names }>[] },
    unknown,
    Names
>;

type MessageSection =
    | "Text"
    | "Presentation"
    | "Released"
    | "Worktree"
    | "Status"
    /** Send again with a model of the person's choice. */
    | "OtherModel"
    /** The rows that modules add (`core:message`). */
    | "Added"
    /** From here on, the form. */
    | "Hint"
    | "Field"
    | "Buttons"
    | "Resume";

/**
 * The app's own sheets with a public body, by the id in their target:
 * `pocket.contribute<CoreScreens["branch"]>("screen:core:sheet:branch", …)`. Draw `BuiltIn`, or each part of a row or
 * section once.
 * @since 1.0.0
 * @experimental
 */
export interface CoreScreens {
    appearance: ScreenBody<
        {
            /** The colors. An id is the theme's own, so it stays the same. */
            themes: readonly CoreScreenRow<{ name: string; light: boolean; current: boolean }>[];
            /** The themes, by their folder's id. */
            looks: readonly CoreScreenRow<{ name: string; usable: boolean; current: boolean }>[];
            textSize: number;
        },
        {
            chooseTheme(id: string): void;
            chooseLook(id: string): void;
            setTextSize(size: number): void;
        },
        "Themes" | "Layout" | "Conversation"
    >;
    shortcuts: ScreenBody<
        { groups: readonly CoreScreenRow<{ title: string }>[]; canReset: boolean },
        { resetAll(): void },
        `group:${string}` | "Footer"
    >;
    folder: FolderScreen;
    model: ModelScreen;
    find: FindScreen;
    branch: ScreenBody<
        {
            branches: readonly CoreScreenRow<{
                kind: "local" | "remote" | "new";
                current: boolean;
                /** Another worktree has it checked out. */
                elsewhere: boolean;
            }>[];
            activeId: string | null;
            canSwitch: boolean;
        },
        { choose(id: string): void },
        `branch:${string}`
    >;
    session: ScreenBody<
        {
            /** An id stays the same: `rename`, `fork`, `archive`, `extension:<module>:<id>`. */
            items: readonly CoreScreenRow<{
                label: string;
                group: string | null;
                caution: boolean;
            }>[];
        },
        { run(id: string): void },
        `item:${string}` | "Draft"
    >;
    usage: ScreenBody<
        {
            providers: readonly CoreScreenRow<{
                state: "ok" | "low" | "limited" | "reset" | "no-data" | "not-reported";
                current: boolean;
            }>[];
            canRefresh: boolean;
        },
        { refresh(): void },
        `provider:${string}`
    >;
    notifications: SectionedScreen<"Status" | "Device" | "Kinds" | "Test">;
    rename: SectionedScreen<"Hint" | "Field" | "Buttons">;
    instructions: SectionedScreen<"Hint" | "Field" | "Buttons">;
    compact: SectionedScreen<"Hint" | "Field" | "Buttons">;
    reset: SectionedScreen<"Hint" | "Field" | "Buttons">;
    menu: SectionedScreen<string>;
    share: SectionedScreen<"Content" | "Note" | "New" | "Recent">;
    worktree: SectionedScreen<"Current" | "Released" | "None" | "Settings">;
    models: SectionedScreen<"Assistant" | "Heading" | "Models">;
    "pi-sessions": SectionedScreen<"Intro" | "Status" | "Search" | "Results" | "Preview">;
    workspace: SectionedScreen<"About" | "Name" | "Folders" | "Place" | "Save" | "Delete">;
    workspaces: ScreenBody<
        {
            workspaces: readonly CoreScreenRow<{
                /** The row of all sessions. */
                all: boolean;
                current: boolean;
                /** How many of its sessions need this person. */
                needs: number;
            }>[];
        },
        { choose(id: string): void },
        `workspace:${string}`
    >;
    "workspace-start": ScreenBody<
        { folders: readonly CoreScreenRow<unknown>[] },
        { choose(id: string): void },
        `folder:${string}`
    >;
    "composer-more": ScreenBody<
        { items: readonly CoreScreenRow<{ label: string; on: boolean }>[] },
        { run(id: string): void },
        `item:${string}`
    >;
    /** A section is a place, by the id it has in Appearance, or `Menu`. */
    places: SectionedScreen<string>;
    /** The picture is the app's: no name or address of it is here. `open` shows it in a tab of its own. */
    image: ScreenBody<unknown, { open(): void }, "Image">;
    "pi-session": SectionedScreen<
        "Title" | "Facts" | "Status" | "Model" | "Continued" | "Messages" | "Continue"
    >;
    "widget-edit": SectionedScreen<"Details" | "Source" | "Note" | "Status" | "Save">;
    /** An artifact's viewer. `Bar` is the view `core:artifact-viewer`, with Close. The page and its state are the app's. */
    viewer: ScreenBody<
        { versions: readonly CoreScreenRow<{ version: number; current: boolean }>[] },
        { show(id: string): void; reload(): void },
        "Bar" | "Page"
    >;
    /**
     * A message's menu, and its form for **Edit and send again** (`editing`). Draw each part of `sections` once, in both.
     * For a row, draw its part or a button of yours that calls `run`.
     */
    message: ScreenBody<
        {
            from: "person" | "pi" | "agent";
            editing: boolean;
            /** A new session opens now. */
            busy: boolean;
            sections: readonly CoreScreenRow<{ id: MessageSection }>[];
            items: readonly CoreScreenRow<{
                id: "fork" | "edit" | "again" | "copy";
                label: string;
                group: string | null;
                usable: boolean;
            }>[];
        },
        { run(id: string): void },
        MessageSection | `item:${string}`
    >;
    /** People. It has no parts: draw `BuiltIn` once, with what you add around it. */
    chat: ScreenBody;
}

/**
 * How PiP's message box is laid out: `pocket.contribute<PipBox>("core:pip-box", …)`. `Strips` (what waits and what goes
 * with the message), `Editor`, and `Send` are required, and `Model` too where there is one. The app keeps the draft, its
 * files, dictation, and sending.
 * @since 1.0.0
 * @experimental
 */
export type PipBox = ViewData<
    {
        /** In the panel, or in the session's place. */
        place: "panel" | "board";
        ready: boolean;
        busy: boolean;
        filled: boolean;
        sending: boolean;
        listening: boolean;
    },
    { focus(): void; insert(text: string): void },
    "Strips" | "Attach" | "Editor" | "Mic" | "Send" | "Model"
>;

/**
 * PiP's mark in the corner: `pocket.contribute<PipMark>("core:pip-mark", …)`. A hold on it talks to PiP.
 * @since 1.0.0
 * @experimental
 */
export type PipMark = ViewData<
    { state: "busy" | "news"; leaving: boolean; label: string; hint: string },
    { open(): void },
    never
>;

/**
 * One row of `core:settings`. Only this row's section, available choices and host controls are supplied.
 * @since 1.0.0
 * @experimental
 */
export type SettingsRow = {
    readonly model: Readonly<{
        section: "app" | "shortcuts" | "window" | "placement" | "passages" | "conversation";
        enabled?: boolean;
        shortcut?: string;
        keyboard?: boolean;
        dictation?: boolean;
        speech?: string | null;
        place?: "floating" | "board";
    }>;
    readonly actions: Readonly<{
        toggle?(): void;
        setup?(): void;
        place?(value: "floating" | "board"): void;
    }>;
    readonly parts: Readonly<Partial<Record<"Shortcut" | "Speech" | "Chords", FunctionComponent>>>;
};

/**
 * A `core:passage` button for the current selection. No selection text, author or draft.
 * @since 1.0.0
 * @experimental
 */
export type PassageAction = ViewData<
    { conversationId: number | null; key: number },
    { askPip?(): void; dismiss(): void },
    never
>;

/**
 * The owner's `core:assistant-setup` card. Render each offered part except optional `Speech` exactly once.
 * @since 1.0.0
 * @experimental
 */
export type AssistantSetup = {
    readonly model: Readonly<{
        state: "checking" | "unavailable" | "working" | "failed" | "local" | "ready" | "missing";
        hush: boolean;
        voice: boolean;
        percent: number;
        failed: string | null;
        update: string | null;
        speech: boolean;
        keys: readonly string[];
    }>;
    readonly actions: Readonly<{ change?(): void; try?(): void }>;
    readonly parts: Readonly<
        Partial<Record<"Setup" | "Steps" | "Issue" | "Speech", FunctionComponent>>
    >;
};

/**
 * A strip over PiP's message box: `pocket.contribute<PipStrip>("core:pip-strip", …)`. Draw nothing with nothing to say.
 * @since 1.0.0
 * @experimental
 */
export interface PipStrip {
    /** PiP's conversation. */
    readonly id: number;
    /** Closes the panel, before a sheet opens. It does nothing where PiP is in the session's place. */
    before(): void;
}

/**
 * A subagent, on the board and on a peek tile. Times are milliseconds on this device's clock. Frozen, and the same
 * object until something of it changes.
 * @since 1.0.0
 * @experimental
 */
export interface SubagentFacts {
    readonly id: number;
    readonly name: string;
    readonly state: "waiting" | "working" | "failed" | "stopped" | "done";
    /** The call it waits on, in a few words. */
    readonly call: string | null;
    /** What it does at this moment. Null until that is known. */
    readonly now: string | null;
    readonly needsYou: boolean;
    /** Its failure was dealt with. */
    readonly dealt: boolean;
    readonly dismissing: boolean;
    readonly asked: string | null;
    readonly error: string | null;
    /** Its report is on the way. */
    readonly reporting: boolean;
    readonly model: string;
    readonly shortModel: string;
    readonly askedAt: number | null;
    readonly answeredAt: number | null;
}

/**
 * A worker or a subagent in the work bar. Times are milliseconds on this device's clock. Frozen, and the same object
 * until something of it changes.
 * @since 1.0.0
 * @experimental
 */
export interface WorkItem {
    readonly key: string;
    readonly id: number;
    readonly kind: "session" | "subagent";
    readonly title: string;
    readonly state: "waiting" | "working" | "queued" | "failed" | "stopped" | "done";
    /** It runs or needs a person. The others are finished work. */
    readonly listed: boolean;
    /** It failed, and nobody has dealt with that. */
    readonly trouble: boolean;
    readonly runsJobs: boolean;
    readonly stoppable: boolean;
    readonly busy: boolean;
    /** The step that a worker said, and when it expects to end. */
    readonly step: Readonly<{ text: string; eta: number | null }> | null;
    readonly started: number | null;
    readonly changed: number;
    readonly waitsSince: number | null;
    readonly endedAt: number | null;
    readonly now: string | null;
    readonly waits: string | null;
    /** A call waits: `parts["call:<key>"]` and `parts["answer:<key>"]` draw it. */
    readonly call: boolean;
    readonly card: boolean;
    readonly error: string | null;
    readonly stoppedBy: string | null;
    readonly stoppedWho: string | null;
    readonly stoppedNote: string | null;
    readonly stoppedAt: number | null;
    readonly asked: string | null;
    readonly model: string;
    readonly dismissing: boolean;
    readonly messages: number;
    readonly jobs: number;
    readonly heavyJobs: number;
    readonly spend: number;
    readonly branch: string | null;
}

/**
 * A session on the Running now board: its run, its schedules, or both. Times are milliseconds on the server's clock.
 * @since 1.0.0
 * @experimental
 */
export interface RunningRow {
    readonly id: number;
    readonly title: string;
    /** Its folder, short, and whole. */
    readonly path: string | null;
    readonly fullPath: string | null;
    readonly color: string;
    /** The session that leads it. */
    readonly lead: number | null;
    readonly work: string | null;
    /** What it waits for, in words, and the question itself. */
    readonly request: string;
    readonly question: string | null;
    readonly step: Readonly<{ text: string; eta: number | null }> | null;
    readonly run: Readonly<{
        busy: boolean;
        runAt: number | null;
        approvals: number;
        call: Readonly<{
            tool: string;
            subject: string;
            agent: string | null;
            since: number;
        }> | null;
        /** The title of the card it waits on. */
        card: string | null;
        /** The message that began it. */
        sent: Readonly<{ text: string; by: string | null; at: number | null }> | null;
        model: string | null;
        spent: number;
        tasks: readonly Readonly<{
            id: string;
            conversationId: number;
            label: string;
            status: string;
            since: number | null;
            agent: string | null;
            /** `actions.log` opens its log. */
            log: string | null;
            heavy: boolean;
            stalled: string | null;
            waitsFor: string | null;
            stoppable: boolean;
        }>[];
    }> | null;
    readonly schedules: readonly RunningSchedule[];
}

/**
 * A schedule on the Running now board. Times are milliseconds on the server's clock.
 * @since 1.0.0
 * @experimental
 */
export interface RunningSchedule {
    readonly key: string;
    readonly id: string;
    readonly session: number;
    readonly sessionTitle: string;
    readonly color: string;
    readonly text: string;
    readonly next: number;
    readonly upcoming: readonly number[];
    readonly zone: string;
    /** How it repeats, in words. */
    readonly repeat: string | null;
    readonly by: string;
    readonly createdAt: number;
    readonly runs: number;
    readonly skipped: number;
    /** Why it does not go out now. */
    readonly held: string | null;
    readonly paused: number | null;
}

/**
 * A session as a peek tile. Frozen, and the same object until something of it changes.
 * @since 1.0.0
 * @experimental
 */
export interface PeekFacts {
    readonly id: number;
    readonly title: string;
    readonly folder: string;
    readonly color: string;
    readonly status: "waiting" | "limited" | "working" | "failed" | "done" | "idle";
    /** It ended, and this browser has not looked since. */
    readonly unseen: boolean;
    readonly busy: boolean;
    /** It waits itself, not only its subagents. */
    readonly waitsItself: boolean;
    readonly agentsWaiting: number;
    readonly agentsWorking: number;
    readonly justLeft: boolean;
    /** Its key, 1 to 9. */
    readonly number: number | null;
    /** Its last lines, or null until they arrive. */
    readonly lines:
        | readonly Readonly<{
              kind:
                  | "user"
                  | "text"
                  | "tool"
                  | "shell"
                  | "ask"
                  | "presented"
                  | "note"
                  | "error"
                  | "other";
              text: string;
              from?: string | null;
              icon?: string | null;
              iconPath?: string | null;
              status?: string;
          }>[]
        | null;
    readonly agents: readonly SubagentFacts[];
    /** A call waits: `parts["call:<id>"]` and `parts["answer:<id>"]` draw it. */
    readonly call: boolean;
}

/**
 * A web editor for the live session draft at `core:composer-editor`. Requires `web.client`'s `editor`
 * permission and the person's choice. Render one labelled textbox with `data-composer-input` or BuiltIn.
 * @since 1.0.0
 * @experimental
 */
export type ComposerEditor = ViewData<
    {
        conversationId: number;
        /** Plain draft with quote text and paste placeholders. Selection offsets are UTF-16 units. */
        text: string;
        start: number;
        end: number;
        direction: "forward" | "backward" | "none";
        focused: boolean;
        composing: boolean;
        /** Hold the editor read-only while the host waits for a receipt. */
        sending: boolean;
        busy: boolean;
        /** False until this connection has an authorized session view. Local edits still work. */
        online: boolean;
        canStop: boolean;
        mode: "steer" | "followUp" | "interrupt";
        /** In delivery order. No message bodies, identifiers or other people's names. */
        queue: readonly Readonly<{
            mode: "steer" | "followUp" | "note" | "report";
            mine: boolean;
        }>[];
        /** Separate draft quotes. Inline quotes remain in text. */
        strips: readonly Readonly<{ text: string }>[];
        placeholder: string;
        sendLabel: string;
        canSubmit: boolean;
        touch: boolean;
        /** Active suggestion id for aria-activedescendant in composer-options, or null. */
        option: string | null;
        attachments: readonly Readonly<{
            key: string;
            name: string;
            size: number;
            state: "uploading" | "done" | "failed";
        }>[];
    },
    {
        /** Commit an edit immediately. Defaults to a caret at the end. */
        edit(
            text: string,
            start?: number,
            end?: number,
            direction?: "forward" | "backward" | "none",
        ): void;
        select(start: number, end?: number, direction?: "forward" | "backward" | "none"): void;
        focus(): void;
        /** Open the host file picker. No paths or upload credentials are exposed. */
        attach(): void;
        remove(key: string): void;
        retry(key: string): void;
        /** Pass an item from the current model.strips, not its text or position. */
        removeQuote(strip: Readonly<{ text: string }>): void;
        /** While busy, on a real click on the editor's button[data-composer-mode] naming this mode. */
        setMode(mode: "steer" | "followUp" | "interrupt", event: MouseEvent): void;
        /** Request host Stop from a real click on this editor's button[data-composer-stop]. */
        stop(event: MouseEvent): void;
        /** Only this editor's real Enter keydown or click on its button[data-composer-submit]. */
        submit(event: KeyboardEvent | MouseEvent): void;
    },
    never
>;

/**
 * A complete message box. Use `pocket.contribute<ComposerFrame>("composer", { data: { frame: true }, ... })`.
 * The original ViewMap["composer"] still gets its automatic frame and only the 3 editor actions.
 * @since 1.0.0
 * @experimental
 */
export type ComposerFrame = ViewMap["composer"] &
    ViewData<
        {
            width: number;
            mode: "steer" | "followUp" | "interrupt";
            released: boolean;
            reserve: number | null;
            quoteStyle: "fade" | "tint" | "ghost" | null;
            quoting: boolean;
            resting: boolean;
            options: Readonly<{
                kind: "history" | "mention" | "slash";
                pick: number;
                count: number;
            }> | null;
            shortModel: string;
            unavailable: boolean;
            listening: boolean;
            canDictate: boolean;
            places: readonly string[];
            news: boolean;
            items: readonly (`core:${string}` | `ext:${string}`)[];
            foldable: readonly Readonly<{
                id: string;
                name: string;
                fold: 1 | 2;
                on: boolean;
                badge: string;
            }>[];
        },
        {
            places(): void;
            dismiss(): void;
            more(ids: readonly string[]): void;
            overflow(ids: readonly string[]): void;
        },
        "Options" | "Hints" | "Mode" | "Mic" | "Stop" | "Send" | `core:${string}` | `ext:${string}`
    >;

/**
 * A replaceable view, not a list of ordered items (`SlotName`).
 * @since 1.0.0
 * @experimental
 */
export type ViewSlot = keyof ViewMap;

/**
 * Draw BuiltIn once to wrap the view, or draw individual parts. Workspace requires Main or its essentials; composer requires Editor
 * and either Footer or Delivery. Draw each part at most once. Use actions only for a person's own gestures.
 * @since 1.0.0
 * @experimental
 */
export type ViewProps<S extends ViewSlot = ViewSlot> = {
    [K in S]: ViewMap[K] & {
        readonly pocket: Pocket;
        readonly slot: K;
        readonly BuiltIn: FunctionComponent;
        /**
         * With `draftVersion`: keeps unsaved work in this place through a new version of the module.
         * @since 1.0.0
         */
        readonly useDraft?: PageProps["useDraft"];
    };
}[S];

/**
 * A view to offer in Appearance → Layout. Give each view in the module a different id, across all slots.
 * @since 1.0.0
 * @experimental
 */
export interface ViewSpec<S extends ViewSlot = ViewSlot> {
    id: string;
    slot: S;
    title: string;
    component: ComponentType<ViewProps<S>>;
    /**
     * A stable id for the shape of its unsaved work. Gives it `useDraft`. Change this id if old drafts no longer fit.
     * @since 1.0.0
     */
    draftVersion?: string;
}

/**
 * How a point holds what modules contribute: `slot` draws one, `list` all in order, `keyed` one for each key.
 * @since 1.0.0
 * @experimental
 */
export type PointMode = "slot" | "list" | "keyed";

/**
 * What `validate` gets of a contribution: its plain data, and whether it draws and runs.
 * @since 1.0.0
 * @experimental
 */
export interface PointCandidate<D = unknown> {
    /** `ext:<module>:<id>`. */
    readonly id: string;
    readonly module: string;
    readonly title: string;
    readonly keys: readonly string[];
    readonly data: D;
    /** It has a component. */
    readonly draws: boolean;
    /** It has a `run`. */
    readonly runs: boolean;
}

/**
 * A place that other modules can contribute to.
 * @since 1.0.0
 * @experimental
 */
export interface PointSpec<P extends object = object, D = unknown> {
    mode: PointMode;
    /** What the point is, for people. */
    title: string;
    /** For a `slot`: what draws when the person chose nothing. A component, or a contribution (`ext:<module>:<id>`). */
    default?: ComponentType<PointProps<P>> | string;
    /** Refuses a contribution: return why, or throw. Return nothing, or true, to take it. Not a promise. */
    validate?(candidate: PointCandidate<D>): string | boolean | void;
}

/**
 * The props of a contribution's component: what the point's owner gives it, and these.
 * @since 1.0.0
 * @experimental
 */
export type PointProps<P extends object = object> = P & {
    /** The `pocket` of the module that contributed it. */
    readonly pocket: Pocket;
    /** The point's full name. On a transcript tool card this includes `/<tool>`, even for a `*` card. */
    readonly slot: string;
    /** What would draw without this one. */
    readonly BuiltIn: FunctionComponent;
    /**
     * With `draftVersion`, in a view or a `pocket-transcript.step-extra` that the app draws: keeps unsaved work in that
     * place through a new version of the module. Not there anywhere else, so check for it.
     * @since 1.0.0
     */
    readonly useDraft?: PageProps["useDraft"];
};

/**
 * What a module contributes to a point.
 * @since 1.0.0
 * @experimental
 */
export interface ContributionSpec<P extends object = object, D = unknown, I = unknown> {
    id: string;
    title: string;
    /** One key or up to 32. On `pocket-transcript.tool` and `pocket-transcript.step-extra`, `*` matches any tool. */
    key?: string | string[];
    /** Its place in a `list`: before this contribution (`ext:<module>:<id>`). */
    before?: string;
    /** Its place in a `list`: after this contribution. */
    after?: string;
    component?: ComponentType<PointProps<P>>;
    /**
     * For a `component` on a screen of another module: the version of its `ScreenContract` that this view is for. Without
     * it, the view gets the plain model and draws `BuiltIn` once.
     * @since 1.0.0
     */
    contract?: number;
    /**
     * For a `component` that the app draws, as a view or on `pocket-transcript.step-extra`: a stable id for the shape of
     * its unsaved work. Gives it `useDraft`. Change this id if old drafts no longer fit. Other lists do not use it yet.
     * @since 1.0.0
     */
    draftVersion?: string;
    run?(input: I): unknown;
    /** Plain data for the point's owner, who gets a copy. */
    data?: D;
}

type Drawings<Map> = {
    [K in keyof Map]: ContributionSpec<Map[K] & object>;
};
type BodyWith<
    P extends ScreenBody,
    M = unknown,
    A = unknown,
    Part extends string = never,
    Omitted extends string = never,
> = ScreenBody<
    Omit<P["model"], keyof M> & M,
    P["actions"] & A,
    Exclude<Extract<keyof P["parts"], string>, Omitted> | Part
> & {
    readonly parts: Readonly<Partial<Record<`beside:${string}`, FunctionComponent>>>;
};
type NamedRows<P extends ScreenBody, K extends keyof P["model"], More = unknown> = {
    [Field in K]: P["model"][Field] extends ReadonlyArray<infer R>
        ? readonly Readonly<R & { label: string } & More>[]
        : never;
};
type EditorBody = BodyWith<
    CoreScreens["rename"],
    {
        value: string;
        busy: boolean;
        canSave: boolean;
        label: string;
        placeholder: string;
    },
    { input(value: string): void; save(): void },
    never,
    "Hint"
>;

/**
 * Full web bodies. Specify `contract: 2` on the contribution. The first contract and layers
 * never gain the extra fields. `input` takes exactly what a person types in this drawing.
 * @since 1.0.0
 * @experimental
 */
export interface ScreenReplacements {
    find: BodyWith<
        FindScreen,
        NamedRows<FindScreen, "results", { snippet: string; speaker: string }> & {
            query: string;
            searching: boolean;
            switches: readonly CoreScreenRow<{ label: string; on: boolean }>[];
        },
        { input(value: string): void; toggle(id: string): void },
        "Search"
    >;
    launcher: BodyWith<
        LauncherScreen,
        NamedRows<LauncherScreen, "results", { detail: string }> & {
            query: string;
            commands: readonly CoreScreenRow<{ label: string; detail: string }>[];
        },
        { command(id: string): void; filter(prefix: "" | "@" | "#" | ">"): void }
    >;
    folder: BodyWith<
        FolderScreen,
        NamedRows<FolderScreen, "entries"> & {
            mode: "new" | "change" | "pick";
            location: string;
            loading: boolean;
            hidden: boolean;
            places: readonly CoreScreenRow<{
                label: string;
                group: "place" | "favorite" | "recent";
            }>[];
        },
        { select(id: string | null): void; visit(id: string): void; toggleHidden(): void },
        never,
        "Footer"
    >;
    model: BodyWith<
        ModelScreen,
        NamedRows<
            ModelScreen,
            "models",
            {
                name: string;
                provider: string;
                context: number;
                images: boolean;
                usable: boolean;
                scoped: boolean;
            }
        > & {
            query: string;
            busy: boolean;
            favoritesOnly: boolean;
            all: boolean;
            thinking: string;
        },
        { input(value: string): void; filter(value: "any" | "favorites" | "scoped" | "all"): void },
        "Search"
    >;
    appearance: BodyWith<
        CoreScreens["appearance"],
        {
            settings: readonly CoreScreenRow<{ value: string; options: readonly string[] }>[];
        },
        { set(id: string, value: string): void }
    >;
    usage: BodyWith<
        CoreScreens["usage"],
        NamedRows<
            CoreScreens["usage"],
            "providers",
            {
                summary: string;
                expanded: boolean;
            }
        >,
        { expand(id: string): void }
    >;
    branch: BodyWith<CoreScreens["branch"], NamedRows<CoreScreens["branch"], "branches">>;
    workspaces: BodyWith<
        CoreScreens["workspaces"],
        NamedRows<CoreScreens["workspaces"], "workspaces">
    >;
    "workspace-start": BodyWith<
        CoreScreens["workspace-start"],
        NamedRows<CoreScreens["workspace-start"], "folders">
    >;
    places: BodyWith<
        CoreScreens["places"],
        { places: readonly CoreScreenRow<{ label: string }>[] },
        { menu(): void }
    >;
    share: BodyWith<
        CoreScreens["share"],
        {
            recent: readonly CoreScreenRow<{ label: string }>[];
            loading: boolean;
            canStart: boolean;
        },
        { start(): void; visit(id: string): void },
        never,
        "Content" | "Note"
    >;
    models: BodyWith<
        CoreScreens["models"],
        {
            engines: readonly CoreScreenRow<{ label: string; ready: boolean; current: boolean }>[];
        },
        { details(id: string): void },
        never,
        "Models"
    >;
    "pi-session": BodyWith<
        CoreScreens["pi-session"],
        {
            label: string;
            folder: string;
            messages: number;
            available: boolean;
            continued: boolean;
        },
        { open(): void },
        never,
        "Status" | "Model" | "Continue"
    >;
    menu: BodyWith<
        CoreScreens["menu"],
        {
            section: string;
            destinations: readonly CoreScreenRow<{ label: string }>[];
        },
        { visit(id: string): void }
    >;
    notifications: BodyWith<
        CoreScreens["notifications"],
        {
            enabled: boolean;
            ready: boolean;
            kinds: readonly CoreScreenRow<{ label: string; hint: string; on: boolean }>[];
        },
        { toggle(id: string): void; test(): void },
        never,
        "Device" | "Status"
    >;
    shortcuts: BodyWith<
        CoreScreens["shortcuts"],
        {
            commands: readonly CoreScreenRow<{
                label: string;
                key: string;
                changed: boolean;
                recording: boolean;
            }>[];
        },
        unknown,
        `command:${string}`
    >;
    "pi-sessions": BodyWith<
        CoreScreens["pi-sessions"],
        {
            query: string;
            loading: boolean;
            matches: readonly CoreScreenRow<{
                label: string;
                folder: string;
                messages: number;
                current: boolean;
            }>[];
        },
        { input(value: string): void; preview(id: string): void }
    >;
    workspace: BodyWith<
        CoreScreens["workspace"],
        {
            name: string;
            ready: boolean;
            folders: readonly CoreScreenRow<{
                label: string;
                selected: boolean;
                other: string | null;
            }>[];
        },
        {
            input(value: string): void;
            toggle(id: string): void;
            browse(): void;
            move(step: -1 | 1): void;
        },
        never,
        "Save" | "Delete"
    >;
    session: BodyWith<CoreScreens["session"]>;
    "composer-more": BodyWith<CoreScreens["composer-more"]>;
    rename: EditorBody;
    instructions: EditorBody;
    compact: EditorBody;
}

type ReviewFlow =
    | "account"
    | "signin"
    | "approval"
    | "spend"
    | "recovery"
    | "sharing"
    | "extensions"
    | "destructive";
type ReviewLayout = Partial<
    Record<
        ReviewFlow | "default",
        {
            frame?: "plain" | "inset" | "rail";
            density?: "normal" | "roomy";
            actions?: "row" | "stack";
            navigation?: "plain" | "index";
        }
    >
>;
type ReviewDirectory = ScreenBody<
    {
        flow: ReviewFlow;
        entries: readonly CoreScreenRow<{
            label: string;
            group: string;
            detail: string;
            current: boolean;
        }>[];
    },
    { visit(id: string): void }
>;

type BodySpec<K, P extends object, D> = K extends keyof ScreenReplacements
    ? | (ContributionSpec<P, D> & { contract?: 1 })
      | (ContributionSpec<ScreenReplacements[K]> & { contract: 2; data?: never })
    : ContributionSpec<P, D>;
type SheetPoints = {
    [K in keyof CoreScreens as `screen:core:sheet:${K}`]: BodySpec<
        K,
        CoreScreens[K],
        K extends "find" ? FindRule : unknown
    >;
};
type PresetItem = `core:${string}` | `ext:${string}:${string}`;
type PresetPart =
    | "workspace"
    | "sessions"
    | "navigation"
    | "topbar"
    | "home"
    | "work"
    | "links"
    | "running"
    | "subagents"
    | "peeks";
type LayoutPreset = {
    look?: string;
    theme?: string;
    text?: number;
    density?: "comfortable" | "compact" | "tight";
    width?: "comfortable" | "wide" | "full";
    sidebar?: "open" | "rail";
    sessionTabs?: boolean;
    sessionDetails?: boolean;
    tiling?: boolean;
    peeks?: boolean;
    group?: "priority" | "recent" | "folder";
    sessionsBy?: "folder" | "workspace";
    split?: PaneLayout | null;
    layout?: Partial<
        Record<SlotName, { order?: PresetItem[]; hidden?: Partial<Record<PresetItem, boolean>> }>
    >;
    railPins?: PresetItem[];
    views?: Partial<Record<PresetPart, `ext:${string}:${string}` | null>>;
};

// These are names, never values or components. Only the current model says which names exist.
type ControlFields = {
    approval: [
        "Title" | "Reason" | "Subject" | "Choice" | "Notice" | "Cancel" | "Confirm",
        "Shield",
    ];
    question: ["Title" | "Reason" | "Fields" | "Notice" | "Cancel" | "Confirm", "Shield"];
    peek: ["Tool" | "Subject" | "Reason", "Shield"];
    call: ["Tool" | "Subject" | "Reason", "Shield"];
    answer: ["Cancel" | "Confirm", "Shield"];
    running: ["Label", "Icon"];
    team: ["Label", "Icon"];
    confirm: ["Title" | "Reason" | "Cancel" | "Confirm", "Shield"];
    "team-confirm": ["Title" | "Jobs" | "Cancel" | "Confirm", "Icon"];
    mode: ["Steer" | "Queue" | "Interrupt", "Label"];
    mic: ["Icon", "Label"];
    stop: ["Label", "Icon"];
    navigation: ["Mark" | "Label" | "Badge", "Hint"];
    account: ["Mark" | "Label", "Hint"];
    sharing: ["Identity" | "Access" | "Remove" | "Confirm", "Hint"];
    publish: ["Notice" | "Version" | "Expiry" | "Copy" | "Open" | "Help" | "Confirm", "Icon"];
};
type ControlRegion<Field> = {
    readonly layout: "stack" | "row" | "grid" | "split";
    readonly tone?: "plain" | "panel" | "stripe" | "strong" | "outline";
    readonly children: readonly (Field | ControlRegion<Field>)[];
};
type ControlChoice = {
    [Flow in keyof ControlFields]: {
        id: string;
        title: string;
        key: Flow;
        component?: never;
        data?: never;
        run(
            model: Readonly<{
                flow: Flow;
                required: readonly ControlFields[Flow][0][];
                optional: readonly ControlFields[Flow][1][];
                active: boolean;
                busy: boolean;
                compact: boolean;
                mode: Flow extends "mode" ? "steer" | "followUp" | "interrupt" : null;
            }>,
        ): ControlRegion<ControlFields[Flow][number]> | null;
    };
}[keyof ControlFields];

type SessionPart = ContributionSpec<Pick<ViewMap["sessions"], "model" | "actions">>;
type FileAction = {
    readonly file: FileViewerProps["file"] & {
        readonly display: string;
        readonly kind: "text" | "image" | "binary" | "folder" | "other";
    };
    leave(): void;
};

/**
 * What each named point accepts. A publisher can extend this interface in a type-only contract.
 * These names guide the editor, not the loader: a point may not be present in this tab.
 * @since 1.0.0
 * @experimental
 */
export interface PointMap extends Drawings<ViewMap & MediaViews & AutomationViews>, SheetPoints {
    "screen:core:panel:launcher": BodySpec<"launcher", LauncherScreen, CommandBindings>;
    "screen:core:panel:review":
        | (ContributionSpec<ReviewDirectory> & { data?: never })
        | (ContributionSpec<object, { layout: ReviewLayout }> & { component?: never; run?: never });
    "core:session-index": ContributionSpec<{
        readonly model: ViewMap["sessions"]["model"] & { readonly scope: string | number };
        readonly actions: ViewMap["sessions"]["actions"] & { back(): void };
    }>;
    "core:navigation-menu": ContributionSpec<
        ViewData<
            {
                type: "tools" | "account" | "activity";
                conversationId: number | null;
                routes: readonly string[];
                custom: boolean;
                hidden: readonly string[];
                pinned: readonly string[];
                rows: readonly Readonly<{
                    id: string;
                    title: string;
                    panelPlace: string | null;
                    here: boolean;
                }>[];
                places: readonly string[];
            },
            { open(id: string): void; pin(id: string): void; prefetch(): void },
            string
        >
    >;
    "browser.start": ContributionSpec<{ readonly steer: boolean }>;
    /** One independently selected host tree. Requires screens access and a local choice. */
    "core:controls": ControlChoice;
    "core:open-file": ContributionSpec<object, unknown, OpenFileInput>;
    "core:composer-editor": ContributionSpec<ComposerEditor>;
    "core:suggest-mentions": ContributionSpec<object, unknown, SuggestMentionsInput>;
    "core:pip-box": ContributionSpec<PipBox>;
    "core:pip-mark": ContributionSpec<PipMark>;
    "core:pip-strip": ContributionSpec<PipStrip>;
    "core:assistant-home": ContributionSpec<object, { hold?: boolean }, void>;
    "core:assistant-setup": ContributionSpec<AssistantSetup>;
    "core:passage": ContributionSpec<PassageAction>;
    /** Propose a preset for explicit review in Appearance. No read access or grant. */
    "core:layout": Pick<ContributionSpec, "id" | "title" | "before" | "after"> & {
        data: { preset: { phone?: LayoutPreset; wide?: LayoutPreset } };
    };
    "core:settings": ContributionSpec<SettingsRow>;
    "core:message": ContributionSpec<MessageRow>;
    "core:plan-bar": ContributionSpec<PlanBar>;
    "core:plan-draft": ContributionSpec<PlanDraft>;
    "core:goal-bar": ContributionSpec<GoalBar>;
    "core:context-summary": ContributionSpec<ContextSummary>;
    "core:memory": ContributionSpec<MemorySheet>;
    /** Mount both host lists once. No account facts or grant callbacks go to the drawing. */
    "core:roster": ContributionSpec<ViewData<{ busy: boolean }, object, "Members" | "Candidates">>;
    "pocket-home.welcome": ContributionSpec<Pick<ViewMap["home"], "model" | "actions">>;
    "pocket-sessions.header": SessionPart;
    "pocket-sessions.search": SessionPart;
    "pocket-sessions.tabs": SessionPart;
    "pocket-sessions.rows": SessionPart;
    "pocket-sessions.row": ContributionSpec<{ readonly session: SessionFacts }>;
    "pocket-composer.model": ContributionSpec<{
        readonly model: Pick<
            ComposerFrame["model"],
            "model" | "shortModel" | "thinking" | "unavailable"
        >;
        readonly actions: Pick<ComposerFrame["actions"], "chooseModel">;
    }>;
    "pocket-topbar.title": ContributionSpec<
        Pick<ViewMap["topbar"], "model" | "actions"> & {
            readonly parts: Pick<ViewMap["topbar"]["parts"], "Open" | "Worktree" | "Label">;
        }
    >;
    "pocket-topbar.button": ContributionSpec<
        ViewData<
            ViewMap["topbar"]["model"] & { button: string },
            ViewMap["topbar"]["actions"],
            string
        >
    >;
    "pocket-transcript.text": ContributionSpec<{
        readonly text: string;
        readonly actions: Pick<ViewMap["message"]["actions"], "file" | "widget">;
    }>;
    "pocket-transcript.tool": ContributionSpec<TranscriptTool>;
    "pocket-transcript.thought": ContributionSpec<TranscriptThought>;
    "pocket-transcript.step-extra": ContributionSpec<TranscriptExtra>;
    "pocket-workspace.pane": ContributionSpec<WorkspacePane>;
    "pocket-files.action": ContributionSpec<
        FileAction,
        { icon?: string; iconPath?: string; extensions?: string[] },
        FileAction
    >;
    "pocket-files.picker": ContributionSpec<{
        readonly model: Readonly<{
            conversationId: number;
            query: string;
            depth: number;
            items: readonly Readonly<{
                id: string;
                name: string;
                folder: boolean;
                open: boolean;
                current: boolean;
                changed: boolean;
            }>[];
        }>;
        readonly actions: { choose(id: string): void };
        readonly parts: Readonly<Partial<Record<`children:${string}`, FunctionComponent>>>;
    }>;
    "pocket-files.viewer": ContributionSpec<
        Pick<FileViewerProps, "bytes"> & { readonly file: FileAction["file"] },
        { reads: "text" | "bytes" }
    >;
    "pocket-running.work-row": ContributionSpec<ViewMap["work"] & { readonly item: WorkItem }>;
    "pocket-running.row": ContributionSpec<{
        readonly row: RunningRow;
        readonly actions: ViewMap["running"]["actions"];
    }>;
    "pocket-peeks.tile": ContributionSpec<{
        readonly tile: PeekFacts;
        readonly actions: ViewMap["peeks"]["actions"];
        readonly parts: Readonly<Partial<Record<"Call" | "Answer", FunctionComponent>>>;
    }>;
}

/**
 * A contribution as `usePoint` gives it. `Component` and `run` are safe: a failure stays with the module that has it.
 * @since 1.0.0
 * @experimental
 */
export interface PointEntry<P extends object = object, D = unknown, I = unknown> {
    /** `ext:<module>:<id>`. */
    readonly id: string;
    readonly module: string;
    readonly title: string;
    readonly data: D;
    /** Draws `fallback` when it fails. */
    readonly Component?: FunctionComponent<P & { fallback?: ComponentChildren }>;
    readonly run?: (input: I) => void;
}

/**
 * What `usePoint` gives for a `keyed` point.
 * @since 1.0.0
 * @experimental
 */
export interface KeyedPoint<P extends object = object, D = unknown, I = unknown> {
    /** The choice for `key`, else the point owner's, else null. Tool cards also check `*` and the tool owner. */
    get(key: string): FunctionComponent<P & { fallback?: ComponentChildren }> | null;
    /** All contributions for `key`. */
    all(key: string): readonly PointEntry<P, D, I>[];
    /** Saves this person's choice, or forgets it with null. Only the point's own module has it. */
    choose?(key: string, id: string | null): void;
}

/**
 * Facts for launchers and commands, not authority to run one. Registration and saved work are separate.
 * @since 1.0.0
 * @experimental
 */
export interface AutomationService {
    get(): Readonly<{
        conversationId: number | null;
        background: boolean;
        /** There is a list of commands to open, also in a subagent's conversation. */
        commands: boolean;
        schedules: boolean;
        count: number;
        paused: number;
        schedule: boolean;
        webhooks: boolean;
        watch: boolean;
        watching: boolean;
        steer: boolean;
        driving: boolean;
    }>;
    open(id: number | null, sheet: "background" | "schedules" | "webhooks"): void;
    schedule(id: number, when: string): Promise<void>;
    watch(id: number, pr?: string): Promise<void>;
    readonly ui: Readonly<{
        Sheet: FunctionComponent<{
            title: string;
            onClose(): void;
            wide?: boolean;
            size?: "small" | "form" | "list" | "wide";
            className?: string;
            actions?: ComponentChildren;
            children?: ComponentChildren;
        }>;
        Confirm: FunctionComponent<{
            open?: boolean;
            title: string;
            text: string;
            yes: string;
            onYes(): void;
            onNo(): void;
        }>;
        countdown(ms: number, now?: number): string;
        formatWhen(ms: number): string;
        formatClock(clock: string): string;
        repeatText(schedule: AutomationSchedule): string | undefined;
        serverClockOffset(): number;
        useSecond(on?: boolean): number;
        focusLost(): boolean;
    }>;
}

type AutomationTiming = {
    next?: number;
    zone?: string;
    every?:
        | { at: string; days?: number[] }
        | { minutes: number; window?: { from: string; to: string; days?: number[] } };
    text: string;
    compactBefore?: boolean;
    version?: string;
};
type AutomationSchedule = AutomationTiming & {
    id: string;
    next: number;
    zone: string;
    version: string;
    repeat?: string;
    by?: string;
    paused?: number;
    pausedBy?: string;
    held?: string;
    runs: number;
    createdAt: number;
    skipped?: number;
    skippedAt?: number;
};
type AutomationAttempt = {
    id: string;
    status: string;
    outcome: string;
    code: number | null;
    startedAt: number;
    endedAt: number | null;
};
type AutomationJob = {
    worker: string;
    jobId: string;
    attemptId: string;
    attempt: number;
    resumedFrom?: string;
    status: string;
    outcome?: string;
    code?: number;
    endedAt?: number;
    lastOutputAt?: number;
    processFreshness: "fresh" | "stale" | "unknown";
    processAlive?: boolean;
    processObservedAt?: number;
};
type AutomationHook = {
    id: string;
    target: number;
    targetTitle: string;
    pip: boolean;
    instructions: string;
    count: number;
    anyone?: boolean;
};
type AutomationRead<T> = Promise<T | undefined>;
type AutomationModel = { conversationId: number; available: boolean };
type AutomationPill = { conversationId: number; count: number; title: string };

/**
 * Props for the 6 independently selectable automation slots. A retired read resolves to undefined.
 * Use pocket.contribute<AutomationViews["core:background"]>("core:background", ...).
 * @since 1.0.0
 * @experimental
 */
export type AutomationViews = {
    "core:background-status": ViewData<AutomationPill, { open(): void }, never>;
    "core:schedules-status": ViewData<
        AutomationPill & {
            schedules: Pick<AutomationSchedule, "text" | "next" | "paused" | "repeat">[];
        },
        { open(): void },
        never
    >;
    "core:background": ViewData<
        AutomationModel & { job?: string; task?: string; steer: boolean; viewer: boolean },
        {
            close(): void;
            list(): AutomationRead<{
                tasks: (AutomationAttempt & {
                    taskId: string;
                    command: string;
                    antigravity: boolean;
                })[];
            }>;
            output(
                id: string,
                from?: number,
            ): AutomationRead<{
                text: string;
                skipped: number;
                to: number;
                item: AutomationAttempt;
            }>;
            jobs(after?: string): AutomationRead<{
                current: AutomationJob[];
                failures: AutomationJob[];
                truncated: boolean;
                next?: string;
            }>;
            stop(id: string): Promise<void>;
            openRun(id: string, report?: boolean): void;
        },
        never
    >;
    "core:schedules": ViewData<
        AutomationModel & {
            schedules: AutomationSchedule[];
            authors: { id: string; name: string }[];
            repeatMinutes: number;
            archived: boolean;
            editable: boolean;
        },
        {
            close(): void;
            running(): void;
            schedule(when: string): Promise<void>;
            addSchedule(draft: AutomationTiming): Promise<void>;
            updateSchedule(id: string, draft: AutomationTiming): Promise<void>;
            pauseSchedule(id: string, paused: boolean): Promise<void>;
            cancelSchedule(id: string): Promise<void>;
        },
        never
    >;
    "core:webhooks": ViewData<
        {
            conversationId: number | null;
            available: boolean;
            here: boolean;
            pip: boolean;
            editable: boolean;
        },
        {
            close(): void;
            visit(id: number): void;
            list(): AutomationRead<{
                publicAddress: boolean;
                hooks: (AutomationHook & { name: string; signed: boolean; lastAt?: number })[];
                repoWatches: (AutomationHook & {
                    repo: string;
                    label?: string;
                    assigned?: boolean;
                    events: string[];
                    branch?: string;
                    lastNewsAt?: number;
                    note?: string;
                    errors: number;
                })[];
            }>;
            create(input: {
                target: "here" | "pip";
                name: string;
                instructions: string;
                signed: boolean;
                anyone: boolean;
            }): AutomationRead<string>;
            edit(id: string, instructions: string): Promise<void>;
            remove(id: string): Promise<void>;
            rotate(id: string): Promise<void>;
            unwatch(id: string): Promise<void>;
            setAnyone(id: string, anyone: boolean): Promise<void>;
        },
        `copy:${string}` | `address:${string}`
    >;
    "core:watch-bar": ViewData<
        AutomationModel & {
            editable: boolean;
            watch: {
                url: string;
                number: number;
                status: string;
                checks?: string;
                title: string;
                sent: number;
                max: number;
                unchecked?: boolean;
                errors: number;
                note?: string;
            };
        },
        { stop(): void },
        never
    >;
};

/**
 * The app's service `core:media`. These destinations can outlive their creation tools.
 * @since 1.0.0
 * @experimental
 */
export interface MediaService {
    /** This person has the list, also while no session is open. */
    offered(place: "artifacts" | "all-artifacts" | "widgets"): boolean;
    available(place: "artifacts" | "all-artifacts" | "widgets"): boolean;
    /** The list that shows now. */
    shown(): "artifacts" | "all-artifacts" | "widgets" | null;
    open(place: "artifacts" | "all-artifacts" | "widgets"): void;
    nextWidget(): boolean;
    /** The favorite widgets, 6 at most, then the open ones that only the rail shows. */
    widgets(): readonly Readonly<{
        id: string;
        name: string;
        /** The name for a narrow rail. */
        short: string;
        icon: string;
        open: boolean;
        /** A press folds it or shows it again. */
        folds: boolean;
        /** It asks for attention. */
        alert: boolean;
    }>[];
    /** Opens one of `widgets()`. */
    openWidget(id: string): void;
}

/**
 * The boards of what runs: the app's service `core:boards`. The counts are of the sessions this person can see.
 * @since 1.0.0
 * @experimental
 */
export interface BoardsService {
    get(): Readonly<{
        /** The board in the session's place. */
        board: string | null;
        /** `sessions` have a turn or a command that runs. `working` and `waiting` are as Activity counts them. */
        running: Readonly<{ sessions: number; working: number; waiting: number }>;
        /** `failed`: those that nobody dealt with. */
        subagents: Readonly<{
            available: boolean;
            working: number;
            waiting: number;
            failed: number;
        }>;
        /** The open session's subagents. `active` includes those that wait. */
        here: Readonly<{ active: number; waiting: number }>;
    }>;
    /** Opens a board, or closes it when it shows. */
    toggle(board: "running" | "subagents"): void;
    /** Loads Running now ahead of a press. */
    prefetch(): void;
    /** Unfolds the open session's subagents over its message box. */
    showHere(): void;
}

/**
 * Peek tiles, other sessions beside the open one: the app's service `core:peeks`.
 * @since 1.0.0
 * @experimental
 */
export interface PeeksService {
    get(): Readonly<{
        /** The server sends peeks. */
        available: boolean;
        on: boolean;
        /** Another session waits for a person. */
        waiting: boolean;
    }>;
    toggle(): void;
}

/**
 * What the point `core:message` gives a row in a message's menu: `pocket.contribute<MessageRow>("core:message", …)`.
 * @since 1.0.0
 * @experimental
 */
export interface MessageRow {
    readonly model: Readonly<{
        conversationId: number;
        /** The message's id in its session. */
        id: string;
        from: "person" | "pi";
        /** Its whole text. */
        text: string;
        /** A fork of it opens now: do not start anything else. */
        busy: boolean;
    }>;
}

/**
 * Props for `pocket.contribute<MediaViews["core:widgets"]>("core:widgets", …)` and the other media slots.
 * A part is a zero-prop component. The controls that grant access never come as actions.
 * @since 1.0.0
 * @experimental
 */
export interface MediaViews {
    "core:artifacts": {
        model: {
            readonly available: boolean;
            readonly conversationId: number | null;
            readonly all: boolean;
            readonly loading: boolean;
            readonly items: readonly Readonly<{
                key: string;
                session: number;
                sessionTitle?: string;
                color?: string;
                id: string;
                title: string;
                type: string;
                kind: string;
                version: number;
                versions: number;
                at: number;
                age: string;
                size: string;
            }>[];
        };
        actions: { open(key: string): void };
        parts: Partial<Record<"Error" | `delete:${string}`, FunctionComponent>>;
    };
    "core:artifact-viewer": {
        model: {
            readonly available: boolean;
            readonly conversationId: number;
            readonly id: string;
            readonly title: string;
            readonly type: "html" | "svg" | "markdown";
            readonly version: number;
            readonly shareable: boolean;
            readonly versions: readonly Readonly<{
                version: number;
                size: number;
                createdAt: number;
            }>[];
        };
        actions: { show(version: number): void; reload(): void; share?(): void; design?(): void };
        parts: { Close: FunctionComponent; Tab: FunctionComponent; Delete?: FunctionComponent };
    };
    "core:artifact-card": {
        model: {
            readonly available: boolean;
            readonly conversationId: number;
            readonly id: string;
            readonly title: string;
            readonly version: number;
            readonly inline: true;
            readonly state: "loading" | "ready" | "failed" | "deleted";
            readonly code?: boolean;
            readonly running?: boolean;
        };
        actions: { open?(): void; showCode?(code: boolean): void };
        parts: { Run?: FunctionComponent; Copy?: FunctionComponent };
    };
    "core:widgets": {
        model: {
            readonly available: boolean;
            readonly conversationId: number | null;
            readonly saved: boolean;
            readonly loading: boolean;
            readonly online: boolean;
            readonly query: string;
            readonly items: readonly Readonly<{
                id: string;
                name: string;
                description?: string;
                version: number;
                favorite: boolean;
                removable: boolean;
            }>[];
        };
        actions: {
            search(text: string): void;
            open(id: string): void;
            favorite(id: string): void;
            share(id: string): void;
            remove(id: string): void;
        };
        parts: Partial<
            Record<
                /** `New` is there with `data: { toolbar: true }`: it leaves the sheet's header. */
                "Error" | "Enable" | "Ask" | "New" | `preview:${string}` | `short:${string}`,
                FunctionComponent
            >
        >;
    };
    "core:widget-card": {
        model: {
            readonly available: boolean;
            readonly conversationId: number;
            readonly id: string | null;
            readonly name: string;
            readonly making: boolean;
            readonly changed: boolean;
        };
        actions: { open?(): void };
        parts: { Preview?: FunctionComponent };
    };
    "core:widget-panel": {
        model: Readonly<{ id: string; available: boolean }> &
            (
                | { readonly part: "pill" }
                | {
                      readonly part: "bar";
                      readonly place: string;
                      readonly changing: boolean;
                      readonly tabs: readonly Readonly<{
                          id: string;
                          current: boolean;
                          wants: boolean;
                          offline: boolean;
                      }>[];
                  }
                | {
                      readonly part: "menu";
                      readonly conversationId: number | null;
                      readonly place: string;
                      readonly places: readonly string[];
                      readonly draft: boolean;
                      readonly favorite: boolean;
                      readonly write: boolean;
                      readonly pinned: number | null;
                      readonly versions: readonly Readonly<{
                          version: number;
                          createdAt: number;
                      }>[];
                  }
            );
        actions: {
            tab?(id: string): void;
            key?(event: KeyboardEvent): void;
            fold?(): void;
            change?(): void;
            move?(place: string): void;
            pin?(version: number | null): void;
            reload?(): void;
            favorite?(): void;
            share?(): void;
            edit?(): void;
        };
        parts: Partial<
            Record<
                | "Title"
                | "Short"
                | "More"
                | "Window"
                | "Alerts"
                | "Live"
                | "Close"
                | `title:${string}`
                | `short:${string}`,
                FunctionComponent
            >
        >;
    };
}

/**
 * What `core:sessions` says of the session that this tab shows. Frozen, and the same object until a fact changes.
 * @since 1.0.0
 * @experimental
 */
export interface ShownSession {
    /** As in its address, or null at home. */
    readonly id: number | null;
    /** The app has the session's facts. The rest says nothing before that. */
    readonly ready: boolean;
    readonly cwd: string | null;
    /** `cwd`, short: `~` stands for the home folder. */
    readonly folder: string | null;
    /** The folder is on another machine, whose files the server cannot read. */
    readonly remote: boolean;
    /** The branch, or null. */
    readonly branch: string | null;
    readonly busy: boolean;
    /** The id of the newest entry, or null. */
    readonly latest: string | null;
    readonly canSteer: boolean;
    /** `canSteer`, and it is this person's turn when the session takes turns. */
    readonly drives: boolean;
    readonly owner: boolean;
    /** The session is gone, or not this person's to see. */
    readonly missing: boolean;
    /** Its worktree was cleaned up. */
    readonly released: boolean;
}

/**
 * The app's service `core:sessions`.
 * @since 1.0.0
 * @experimental
 */
export interface SessionsService {
    get(): ShownSession;
    /** Calls `run` when a fact changes. Returns how to stop. */
    subscribe(run: () => void): () => void;
    /** A path as the app shows it. */
    short(path: string): string;
}

/**
 * One entry of the current session's artifact list. No content, saved state, asset names or share tokens.
 * @since 1.0.0
 * @experimental
 */
export interface ArtifactFacts {
    readonly conversationId: number;
    readonly id: string;
    readonly title: string;
    readonly type: "html" | "markdown" | "svg";
    readonly shareable: boolean;
    readonly versions: readonly {
        readonly version: number;
        readonly createdAt: number;
        readonly size: number;
    }[];
}

/**
 * One inspected element. These are untrusted strings, including `html`: never insert them as markup.
 * @since 1.0.0
 * @experimental
 */
export interface ArtifactTarget {
    pid?: string;
    selector: string;
    tag: string;
    text: string;
    html: string;
    rect: { x: number; y: number; width: number; height: number };
    styles: Record<string, string>;
}

/**
 * Only for one mounted interactive frame. False for a stale frame, invalid input or a refused action.
 * @since 1.0.0
 * @experimental
 */
export interface ArtifactControls {
    inspect(on: boolean): boolean;
    editText(on: boolean): boolean;
    tweak(values: Record<string, string | number | boolean | null>): boolean;
    highlight(
        targets: readonly {
            selector: string;
            pid?: string;
            label?: string | number;
            reveal?: boolean;
        }[],
    ): boolean;
    goto(slide: number): boolean;
}

/**
 * An existing version of an HTML artifact, in the app's sandbox. The inspector sends checked but untrusted data.
 * @since 1.0.0
 * @experimental
 */
export interface ArtifactFrameProps {
    conversationId: number;
    id: string;
    version: number;
    mode?: "preview" | "thumbnail" | "interactive";
    class?: string;
    title?: string;
    colorScheme?: "light" | "dark";
    onLoad?(): void;
    onReady?(controls: ArtifactControls): void;
    onPick?(target: ArtifactTarget): void;
    onEdit?(target: ArtifactTarget, before: string, after: string): void;
    onSize?(height: number): void;
    onPin?(label: string, rect: ArtifactTarget["rect"] | null): void;
    onDeck?(slides: number, current: number): void;
    onTweaks?(
        knobs: readonly {
            name: string;
            label?: string;
            type: "range" | "color" | "select" | "toggle" | "text";
            value: string | number | boolean;
            min?: number;
            max?: number;
            step?: number;
            unit?: string;
            options?: string[];
        }[],
    ): void;
}

/**
 * The `core:artifacts` service. Only the session open in this tab, and only HTML for the frame, URL and sharing.
 * @since 1.0.0
 * @experimental
 */
export interface ArtifactsService {
    get(conversationId: number | null): readonly ArtifactFacts[] | null;
    subscribe(run: () => void): () => void;
    readonly Frame: FunctionComponent<ArtifactFrameProps>;
    url(conversationId: number, id: string, version: number): string | null;
    /** Opens the app's share sheet. Never publishes a link. */
    share(conversationId: number, id: string, version: number): boolean;
}

/**
 * Plan mode in the session that this tab shows: the app's service `core:plan`.
 * @since 1.0.0
 * @experimental
 */
export interface PlanService {
    /** `available`: this person can turn it on or off here. */
    get(): Readonly<{ on: boolean; available: boolean }>;
    set(on: boolean): Promise<void>;
}

/**
 * Done when, in the session that this tab shows: the app's service `core:goals`. It says what is on now, also when
 * another module than Pi Pocket's own does the work.
 * @since 1.0.0
 * @experimental
 */
export interface GoalsService {
    /** This person can set a check here. */
    available(): boolean;
    /** Pi keeps going until `command` passes. */
    set(command: string): Promise<void>;
}

/**
 * The lessons that Pi keeps: the app's service `core:memory`.
 * @since 1.0.0
 * @experimental
 */
export interface MemoryService {
    /** Memory is on, and a session is open. */
    available(): boolean;
    /** How many lessons apply here, in words. "" until they are known. */
    hint(): string;
    /** Opens the sheet of lessons, which the point `core:memory` draws. `draft`: the start of a new lesson. */
    open(draft?: string): void;
    /** This person can save a lesson here. It may have to wait for the owner. */
    canRemember(): boolean;
    /**
     * What waits for the owner, across every project and session. `restart`: the server must restart to list it. Null
     * for everyone else, and until it is known. `id`: PiP's conversation, else what this tab shows. The server
     * answers only for the owner's own PiP.
     */
    queue(id?: number): Readonly<{ count: number; restart: boolean }> | null;
    /** Opens the sheet of what waits for the owner. */
    review(id?: number): void;
    /** Saves a lesson for this project. `pending`: it waits for the owner. */
    remember(text: string): Promise<{ pending: boolean }>;
    /** How this browser shows a lesson that waits in activity that is folded. */
    folded(): "card" | "badge";
    setFolded(as: "card" | "badge"): void;
}

/**
 * What the point `core:plan-bar` gives, over the message box: `pocket.contribute<PlanBar>("core:plan-bar", …)`. It also
 * shows with plan mode off, for a plan that Pi wrote before. Mount `Approve` when `parts` has it.
 * @since 1.0.0
 * @experimental
 */
export type PlanBar = ViewData<
    {
        conversationId: number;
        on: boolean;
        /** A subagent follows its session's plan mode. */
        subagent: boolean;
        /** It is someone else's turn. */
        blocked: boolean;
        /** Pi has answered since plan mode went on. */
        proposed: boolean;
        /** The number of the plan that Pi wrote, or null. */
        draft: number | null;
        canTurnOff: boolean;
    },
    {
        off(): void;
        /** Opens the plan that Pi wrote. */
        review(): void;
    },
    never
> & { readonly parts: { readonly Approve?: FunctionComponent } };

/**
 * What the point `core:plan-draft` gives, in the sheet of a plan that Pi wrote. Mount `Text` and `Approve` when `parts`
 * has them: a person approves what they read. With `data: { toolbar: true }`, `Copy` leaves the header and is yours to
 * place.
 * @since 1.0.0
 * @experimental
 */
export type PlanDraft = ViewData<
    {
        conversationId: number;
        rev: number;
        /** Why there is no plan to read (yet), or null. */
        message: string | null;
        canEdit: boolean;
        saving: boolean;
    },
    {
        /** Puts words that ask for a change in the message box. */
        request(): void;
    },
    never
> & {
    readonly parts: {
        readonly Text?: FunctionComponent;
        readonly Approve?: FunctionComponent;
        readonly Copy?: FunctionComponent;
    };
};

/**
 * What the point `core:goal-bar` gives, over the message box, while a session has a check.
 * @since 1.0.0
 * @experimental
 */
export type GoalBar = ViewData<
    {
        conversationId: number;
        command: string;
        status: "working" | "met" | "gave-up";
        /** The checks so far, of `max`. */
        tries: number;
        max: number;
        paused: boolean;
        canClear: boolean;
    },
    { clear(): void },
    never
>;

/**
 * What the point `core:context-summary` gives, for the summary that stands for earlier messages. Mount `Text` while it
 * is open.
 * @since 1.0.0
 * @experimental
 */
export type ContextSummary = ViewData<
    {
        conversationId: number;
        /** The entry's id. */
        id: string;
        open: boolean;
        /** The messages that it cites. */
        sources: readonly Readonly<{ id: number; clipped: boolean }>[];
    },
    {
        toggle(): void;
        /** Goes to a message that it cites. */
        jump(id: number): void;
    },
    never
> & { readonly parts: { readonly Text?: FunctionComponent } };

/**
 * A lesson, with what this person may do with it.
 * @since 1.0.0
 * @experimental
 */
export interface MemorySheetLesson {
    readonly id: string;
    readonly text: string;
    /** "Pi", "you", or a name. */
    readonly by: string;
    /** Whom Pi saved it for, when that is someone else. */
    readonly forWhom: string | null;
    /** The session it came from. */
    readonly from: Readonly<{ id: number; title: string }> | null;
    /** How long ago, in words. */
    readonly when: string;
    /** Where it applies, in words. */
    readonly reach: string;
    /** It is new, or a change to it waits for the owner. */
    readonly waiting: boolean;
    readonly proposal: Readonly<{ says: string; text: string | null }> | null;
    readonly canEdit: boolean;
    readonly canForget: boolean;
    readonly canWithdraw: boolean;
}

/**
 * What the point `core:memory` gives, in the sheet of lessons. For the owner, `parts` has `lesson:<id>` for each lesson
 * in `waiting`, with its words, Approve and Discard: mount them all. With `data: { loading: true }` it also draws the wait
 * for the first lessons and a failure to load them (`loaded` is false). Without it, the app draws those.
 * @since 1.0.0
 * @experimental
 */
export type MemorySheet = ViewData<
    {
        conversationId: number;
        /** It is the queue of what waits, across every project and session. */
        pendingOnly: boolean;
        /** False before the first lessons are here, for a view with `data: { loading: true }`. `error` says why, if known. */
        loaded: boolean;
        project: string | null;
        /** The scope that shows. Null in the queue. */
        scope: "project" | "everywhere" | "session" | null;
        scopes: readonly Readonly<{
            id: "project" | "everywhere" | "session";
            label: string;
            short: string;
            count: number;
            waiting: number;
        }>[];
        waiting: readonly MemorySheetLesson[];
        lessons: readonly MemorySheetLesson[];
        /** The lessons in this scope, of `room`. */
        kept: number;
        room: number | null;
        full: boolean;
        maxLength: number;
        canAdd: boolean;
        /** Words to begin a new lesson with. */
        draft: string;
        saving: boolean;
        /** Goes up each time something was saved. A refusal leaves it. */
        saved: number;
        error: string | null;
    },
    {
        choose(scope: "project" | "everywhere" | "session"): void;
        retry(): void;
        add(text: string): void;
        edit(id: string, text: string): void;
        forget(id: string): void;
        /** Takes back this person's own proposal. */
        withdraw(id: string): void;
        /** Opens the session that a lesson came from. */
        open(id: string): void;
    },
    `lesson:${string}`
>;

/**
 * What Home shows of the app, besides its model. Frozen, and the same object until a fact changes.
 * @since 1.0.0
 * @experimental
 */
export interface HomeFacts {
    /** The session list stands beside Home, so Home does not have to draw it. */
    readonly beside: boolean;
    /** This person can start a session. */
    readonly canStart: boolean;
    /** The folder where a new session starts, as the app shows it. Null for who cannot start one. */
    readonly start: { readonly path: string; readonly name: string } | null;
    /** The person groups sessions by workspace. */
    readonly grouped: boolean;
    /** The workspace that shows, or null for all sessions. `letter` is null for one that is only a folder. */
    readonly workspace: {
        readonly name: string;
        readonly letter: string | null;
        readonly color: string;
        readonly folders: number;
    } | null;
    /** How many models there are. */
    readonly models: number;
    /** Lancet Guard, or null when this server has none. */
    readonly guard: "on" | "off" | "failed" | null;
    /** The theme's name. */
    readonly look: string;
    readonly tiled: boolean;
    /** The sidebar is folded. */
    readonly folded: boolean;
    /** The menu is open. */
    readonly menuOpen: boolean;
}

/**
 * How the app's own rows show a session.
 * @since 1.0.0
 * @experimental
 */
export interface HomeRow {
    /** The classes of its square: `waiting`, `limited`, `working`, `failed`, `failed seen`, `fresh`, or `seen`. */
    readonly mark: string;
    /** Its folder's color. */
    readonly color: string;
    readonly status: { readonly text: string; readonly alert: boolean } | null;
    /** Its age, short: "5m". */
    readonly age: string;
    readonly folder: string;
    /** The folder that its worktree was made from. For the owner only, else null. */
    readonly source: string | null;
    /** Its whole path. For the owner only, else null. */
    readonly path: string | null;
}

/**
 * The app's service `core:home`.
 * @since 1.0.0
 * @experimental
 */
export interface HomeService {
    get(): HomeFacts;
    /** Calls `run` when a fact changes. Returns how to stop. */
    subscribe(run: () => void): () => void;
    /** The sessions that Alt+1 to Alt+9 open, in that order, then the rest. Ids. */
    order(): readonly number[];
    /** What goes on in a session. `active`: it, its subagents, or its commands. Null for one that is not listed. */
    work(
        id: number,
    ): { readonly state: "working" | "waiting" | null; readonly active: boolean } | null;
    /** Null for one that is not listed. */
    row(id: number): HomeRow | null;
    /** "Draft" beside a title, for a session with an unsent message here. It never gives the text to the module. */
    readonly Draft: FunctionComponent<{ id: number; labelId: string }>;
    /** No sheet or launcher is over Home, so a plain key can be Home's. */
    keysFree(): boolean;
    /** What a tap opens. Each one checks the person's role. */
    start(): void;
    menu(): void;
    appearance(): void;
    providers(): void;
    /** An index of all sessions. Back gives the focus to `from`. */
    index(scope: "all" | "work" | "attention", from?: Element): void;
}

/**
 * A session as `core:session-list` gives it. Frozen, and the same object until a fact of it changes.
 * @since 1.0.0
 * @experimental
 */
export interface SessionFacts extends ViewSession {
    /** How many linked sessions are under it, at any distance. Null for none. */
    readonly kids: number | null;
    /** How many of those wait or failed. */
    readonly trouble: number;
    /** It has no title of its own yet. */
    readonly untitled: boolean;
    readonly folder: string;
    /** The folder that it counts in: its project, or its own. */
    readonly root: string;
    /** The id of its workspace, while the person groups by workspace. */
    readonly workspace: string | null;
    readonly color: string;
    /** The branch of its worktree. */
    readonly branch: string | null;
    /** Its worktree was released: read-only. */
    readonly released: boolean;
    readonly model: string | null;
    /** Its square: `waiting`, `limited`, `working`, `failed`, `fresh`, or `seen`, and what that says. */
    readonly mark: Readonly<{ shape: string; label: string }>;
    /** What the row says in place of its age. */
    readonly status: Readonly<{
        text: string;
        label: string;
        alert: boolean;
        indicated: boolean;
        showsUnread: boolean;
    }> | null;
    /** What its age counts from, on this device's clock. */
    readonly at: number;
    readonly endedAt: number | null;
    readonly limitedUntil: number | null;
    /** It, its subagents, or its commands work. */
    readonly active: boolean;
    readonly failed: boolean;
    /** The person marked it unread. */
    readonly marked: boolean;
    /** It finished, and the person has not seen that. */
    readonly finished: boolean;
    /** It has unread messages between people. */
    readonly chat: boolean;
    /** It is on its way to or from the archive. */
    readonly moving: boolean;
    /** Since when it waits, on how many calls, and whether a card waits. `Ask` has what the calls say. */
    readonly waits: Readonly<{ since: number; calls: number; card: boolean }> | null;
    /** Its only call was answered here, and the server has not said so yet. */
    readonly answered: boolean;
    /** Why it needs the person, in words, when it does not wait on a call. */
    readonly why: string | null;
    /** This person can dismiss what failed. */
    readonly dismissible: boolean;
    readonly agents: Readonly<{ working: number; waiting: number; failed: number }>;
    /** How many commands run. */
    readonly background: number;
    /** Someone else is in it: `Person` draws them. */
    readonly person: boolean;
}

/**
 * A workspace of the session list.
 * @since 1.0.0
 * @experimental
 */
export interface SessionWorkspace {
    readonly id: string;
    readonly name: string;
    /** Null for one that is only a folder. */
    readonly letter: string | null;
    readonly color: string;
    readonly folders: readonly string[];
}

/**
 * What a session list shows. Frozen, and the same object until a fact changes.
 * @since 1.0.0
 * @experimental
 */
export interface SessionListFacts {
    readonly loaded: boolean;
    readonly sessions: readonly SessionFacts[];
    readonly pinned: readonly number[];
    /** The session that the tab marks open. */
    readonly openId: number | null;
    /** The person groups sessions by workspace. */
    readonly grouped: boolean;
    /** The workspace that shows, or null for all sessions. */
    readonly workspace: SessionWorkspace | null;
    readonly workspaces: readonly SessionWorkspace[];
    /** How the person groups the list. */
    readonly group: "recent" | "folder" | "priority";
    /** The person wants folders and tags on rows. */
    readonly details: boolean;
    readonly canSteer: boolean;
    /** The index of sessions is open over the list. */
    readonly indexOpen: boolean;
    /** The keys for a new session, to put after a button's title. */
    readonly startHint: string;
}

/**
 * What a module added to the session list: a chip, an action (`run(ids)`), or a filter (`run()`).
 * @since 1.0.0
 * @experimental
 */
export interface SessionListAdd {
    readonly key: string;
    readonly title: string;
    readonly label?: string;
    readonly iconPath?: string | null;
    readonly badge?: string;
    /** An action that is a button on each row too. */
    readonly row?: boolean;
    /** A filter that narrows the list now. */
    readonly on?: boolean;
    readonly tag?: string;
    readonly run?: (ids?: readonly number[]) => void;
}

/**
 * The list's own selection, for the Select of a session's menu.
 * @since 1.0.0
 * @experimental
 */
export interface SessionSelection {
    select(id: number): void;
    clear(): void;
    count(): number;
}

/**
 * The app's service `core:pip`: where PiP is, and to open and close it. It gives no conversation, no draft, and no way to
 * send a module's own text: that is `pocket.pip.ask`.
 * @since 1.0.0
 * @experimental
 */
export interface PipService {
    /** The same frozen object until a fact changes. */
    get(): Readonly<{
        /** This person has a PiP now: it is the owner's, while its module runs. */
        available: boolean;
        open: boolean;
        /** In the session's place, not in the corner. */
        board: boolean;
        busy: boolean;
        /** It said something that the person did not see. */
        news: boolean;
        assistant: boolean;
        shortcut: string;
        dictation: boolean;
    }>;
    /** Calls `run` when a fact changes. Returns how to stop. */
    subscribe(run: () => void): () => void;
    open(): void;
    toggle(): void;
    close(): void;
    /** Open the screen without starting dictation. */
    assistant(): void;
    /** Open Pocket Models, never start a download. */
    setup(): void;
    /** Use only during this rail item's own press. The host handles the gesture. */
    hold(event: PointerEvent): void;
    /**
     * Sends the words that the person typed after this module's own command, exactly as they are, as the person's message.
     * Call it in the `run` of a launcher action's `slash`, before any `await`.
     */
    say(words: string): Promise<PipAskResult>;
}

/**
 * The app's service `core:session-list`: what a session list shows, and what it can do.
 * @since 1.0.0
 * @experimental
 */
export interface SessionListService {
    get(): SessionListFacts;
    /** Calls `run` when a fact changes, or the connection. Returns how to stop. */
    subscribe(run: () => void): () => void;
    /** `"open"`, `"connecting"`, or `"closed"`. */
    connection(): string;
    /** The sessions that Alt+1 to Alt+9 open, in that order, then the rest. Ids. */
    order(): readonly number[];
    ago(at: number): string;
    when(at: number): string;
    /** No sheet or launcher is open, so a plain key can be the list's. */
    keysFree(): boolean;
    /** What modules add: chips and search words of a session, and the actions and filters of the list. */
    chips(id: number): readonly SessionListAdd[];
    words(id: number): readonly string[];
    actions(): readonly SessionListAdd[];
    filters(): readonly SessionListAdd[];
    /** Whether the filters that are on keep a session. Null when none is on. */
    filter(): ((id: number) => boolean) | null;
    /** Says that a session has an unsent message here. The module never gets the text. */
    readonly Draft: FunctionComponent<{ id: number; labelId?: string }>;
    /** The picture of someone else in a session. */
    readonly Person: FunctionComponent<{ id: number; size?: number }>;
    /** The app draws the waiting call and answers. Put Ask beside the row button in a position: relative container. */
    readonly Ask: FunctionComponent<{
        id: number;
        open?: boolean;
        showFolder?: boolean;
        onToggle?(): void;
        onAnswered?(answer: { more: boolean }): void;
    }>;
    /** Opens a session's menu, at a point for a pointer. `selection`: what its Select starts. */
    menu(
        id: number,
        options?: { at?: { x: number; y: number }; selection?: SessionSelection },
    ): void;
    /** Each action leaves out ids that are not in the person's list, and does nothing for who may not do it. */
    archive(ids: number | readonly number[], archived: boolean): void;
    pin(ids: number | readonly number[], pinned: boolean): void;
    markRead(ids: number | readonly number[]): void;
    dismiss(ids: number | readonly number[]): void;
    openCard(id: number): void;
    /** Opens an index: all, at work, needing attention, or one session's family. Back gives the focus to `from`. */
    index(
        scope: "all" | "work" | "attention" | number | string,
        options?: {
            query?: string;
            filter?: "all" | "attention" | "working" | "pinned" | "archived";
            from?: Element;
        },
    ): void;
    launcher(): void;
    chooseWorkspace(): void;
    /** Null shows all sessions. */
    showWorkspace(id: string | null): void;
    setGroup(group: "recent" | "folder" | "priority"): void;
}

/**
 * A tile of the app's places.
 * @since 1.0.0
 * @experimental
 */
export interface PlaceTileProps {
    place: {
        id: string;
        label: string;
        icon?: string;
        iconPath?: string;
        /** What it opens shows now. */
        on?: boolean;
        run(): void;
        dot?: boolean;
        dotLabel?: string;
        count?: number;
        /** What `count` counts, for screen readers. */
        counted?: string;
        badge?: string;
    };
}

/**
 * How a module arranges a slot: items to hide, and an order for some of them. The named items take the places those
 * items had, in this order; the rest stay. The app's items are `core:…`, extensions' `ext:<module>:<id>`.
 * @since 0.19.0
 * @experimental
 */
export interface Arrangement {
    /**
     * Ids of items to hide. Fixed items (the menu, Lancet Guard, the connection's warning) always show.
     * @since 0.19.0
     * @experimental
     */
    hide?: string[];
    /**
     * Ids of items, in the order they show.
     * @since 0.19.0
     * @experimental
     */
    order?: string[];
}

/**
 * How a group of tool calls counts a call: "messaged 2 sessions".
 * @since 0.14.0
 */
export interface CallSummary {
    /**
     * The verb: `"messaged"`.
     * @since 0.14.0
     */
    verb: string;
    /**
     * The noun that the calls count: `"session"`.
     * @since 0.14.0
     */
    noun?: string;
    /**
     * The argument whose values the calls count by: `"to"`.
     * @since 0.14.0
     */
    by?: string;
}

/**
 * What `pocket.surfaceComponent` registers: how this browser draws a component the module added with
 * `web.surfaceComponent` on the server. The renderer is the owner's installed code, never the card's.
 * @since 0.31.0
 * @experimental
 */
export interface SurfaceRenderSpec {
    /** The type the server registered, `x.<module>.<Name>`. */
    type: string;
    /** What the app renders for each component of that type. */
    render: ComponentType<SurfaceRenderProps>;
}

/**
 * The props of a surface component's renderer. It reads props and data, may bind one value, and makes no new kinds of
 * action: `act` presses one of the card's own buttons.
 * @since 0.31.0
 * @experimental
 */
export interface SurfaceRenderProps {
    /** The component's props as the card gave them, with expressions worked out. */
    props: Record<string, unknown>;
    /** The data at the component's `bind` path; undefined without one. */
    value: unknown;
    /** Sets the bound value for everyone. The server checks it against the schema `bind` gave. */
    set(next: unknown): void;
    /** Presses a Button of the card by its id: only the card's own actions. */
    act(button: string): void;
    /** True when the card ended or this person may not use the component. */
    disabled: boolean;
}

/**
 * What `web.surfaceComponent` registers on the server.
 * @since 0.31.0
 * @experimental
 */
export interface SurfaceComponentSpec {
    /** `x.<module>.<Name>`: the module's name, then letters and digits. */
    type: string;
    /** A pi-schema for the component's props (every key but `type`, `bind`, and `who`). */
    props: object;
    /** A pi-schema for the one value it binds (`bind: "/path"`). Without it the component binds nothing. */
    bind?: object;
    /** Its plain text for the transcript, an export, a chat, and browsers without its module. Up to 500 characters. */
    text(props: Record<string, unknown>, data: Record<string, unknown>): string;
}

/**
 * A code fence renderer for one or more languages.
 * @since 0.28.0
 * @experimental
 */
export interface FenceSpec {
    /** The registration's id in the module. */
    id: string;
    /** Code fence languages that this component draws. Matching ignores case. */
    langs: string[];
    /** What the app renders for matching code fences. */
    component: ComponentType<FenceProps>;
}

/**
 * Sets an inline or display math renderer.
 * @since 0.28.0
 * @experimental
 */
export interface MathInlineSpec {
    /** The registration's id in the module. */
    id: string;
    /** Mounts math into a code element, with its source and whether it is display math. */
    mount(element: HTMLElement, source: string, display: boolean): void;
}

/**
 * How the calls of one of the module's tools show in transcripts and peek tiles. Each function gets a copy of the
 * call's arguments.
 * @since 0.14.0
 */
export interface ToolCallSpec<A = Record<string, unknown>> {
    /**
     * The tool's name, as Pi calls it. It must be a tool of the module's own extensions.
     * @since 0.14.0
     */
    tool: string;
    /**
     * The name of one of the app's icons, for peek tiles.
     * @since 0.14.0
     */
    icon?: string;
    /**
     * An icon of your own, for peek tiles: a stroked path in a 24 × 24 box.
     * @since 0.14.0
     */
    iconPath?: string;
    /**
     * The words of the call's line: `"start session"`.
     * @since 0.14.0
     */
    label: (args: A) => string;
    /**
     * What the call acts on.
     * @since 0.14.0
     */
    subject?: (args: A) => string;
    /**
     * How a group of calls counts this call.
     * @since 0.14.0
     */
    summary?: (args: A) => CallSummary;
    /**
     * What a finished call came to, in a few words on the right of its line: `"3 failed"`. The error of a failed call
     * and the decisions of people stay the app's.
     * @since 1.0.0
     * @experimental
     */
    outcome?: (call: ToolCallView<A>) => string | undefined;
    /**
     * Draws the opened call in the place of its input and output, which the person can still show. The app draws a call
     * that waits, or was denied or stopped, and one whose component throws.
     * @since 1.0.0
     * @experimental
     */
    component?: ComponentType<ToolCallProps<A>>;
}

/**
 * One call of a module's tool, as a frozen copy.
 * @since 1.0.0
 * @experimental
 */
export interface ToolCallView<A = Record<string, unknown>> {
    /** The call's id. */
    readonly id: string;
    /** The session it is in. */
    readonly conversationId: number;
    /** The tool's name. */
    readonly tool: string;
    /** What Pi gave the tool. Long text is cut while `clipped` is true. */
    readonly args: Readonly<A>;
    /** How it stands. */
    readonly state: "running" | "ok" | "failed";
    /** The text the tool gave: while it runs, the end of it so far. */
    readonly output: string;
    /** The `details` of the tool's result. Large ones are missing, or only in part, while `clipped` is true. */
    readonly details: unknown;
    /** Whether something above is not whole: `load` gets it. */
    readonly clipped: boolean;
}

/**
 * The props of a tool call's `component`.
 * @since 1.0.0
 * @experimental
 */
export interface ToolCallProps<A = Record<string, unknown>> {
    readonly pocket: Pocket;
    readonly call: ToolCallView<A>;
    /** Gets the whole of a stored call. `call` then changes. A failure shows in a notice, and `call` stays clipped. */
    readonly load: () => Promise<void>;
    /** The call's input and output as the app draws them. */
    readonly BuiltIn: FunctionComponent;
}

/**
 * A path tap for `core:open-file`. The app expands a leading `~/` and separates the line number.
 * @since 1.0.0
 * @experimental
 */
export interface OpenFileInput {
    readonly path: string;
    readonly line?: number;
    /** A literal edit target. Use files.view, never a search for a similar name. */
    readonly exact?: true;
}

/**
 * One request to `core:suggest-mentions`. Only the words after `@` are shared.
 * @since 1.0.0
 * @experimental
 */
export interface SuggestMentionsInput {
    /** Null on focus, to get ready. An empty string means a bare @. */
    readonly query: string | null;
    /** The first query at this @. */
    readonly fresh: boolean;
    readonly signal: AbortSignal;
    /** Call again when the results change. Stop on abort. */
    readonly show: (answer: {
        items?: {
            label: string;
            text: string;
            hint?: string;
            icon?: string;
            labelHits?: number[];
            hintHits?: number[];
            typed?: string;
            more?: boolean;
        }[];
        loading?: string;
        note?: string;
        empty?: string;
    }) => void;
}

/**
 * A file or folder from `core:files`, with its full path and the name to display.
 * @since 1.0.0
 * @experimental
 */
export type FilePreview = { path: string; display: string } & (
    | { kind: "text"; size: number; text: string; truncated: boolean }
    | { kind: "image" | "binary" | "other"; size: number }
    | { kind: "folder"; entries: { name: string; dir: boolean }[]; truncated: boolean }
);

/**
 * The app's `core:files` service. Session requests check the current person and session before and after the request.
 * @since 1.0.0
 * @experimental
 */
export interface FilesService {
    view(id: number, path: string): Promise<FilePreview>;
    find(
        id: number,
        path: string,
    ): Promise<
        | (FilePreview & { target?: string })
        | {
              kind: "matches";
              whole: boolean;
              matches: { path: string; display: string }[];
              more: number;
          }
        | { kind: "missing"; folder?: { path: string; display: string } }
    >;
    changes(id: number): Promise<{
        repo?: { root: string; branch?: string; head?: string };
        files: {
            path: string;
            kind: "modified" | "added" | "deleted" | "renamed" | "new";
            added?: number;
            removed?: number;
            byPi: boolean;
            version?: string;
        }[];
        more: number;
        piOnly: { path: string; entryId: number }[];
    }>;
    /** First check, then each change of this session's list. Call changes(id) in run. Returns how to stop. */
    onChanges(id: number, run: () => void): () => void;
    diff(id: number, path: string): Promise<string>;
    revert(id: number, path: string): Promise<{ ok: true }>;
    reveal(id: number, path: string): Promise<{ ok: true }>;
    bytes(
        id: number,
        path: string,
        options: { size?: number | null; signal: AbortSignal },
    ): Promise<ArrayBuffer>;
    url(id: number, path: string, options?: { download?: boolean }): string;
    list(options?: { ifMissing?: boolean }): void;
    suggest(text: string): {
        items: {
            path: string;
            dir: boolean;
            name: string;
            parent: string;
            nameHits: number[];
            parentHits: number[];
        }[];
        loading: boolean;
        truncated: boolean;
    };
    onList(run: () => void): () => void;
    switchBranch(from: string): void;
    keysFree(): boolean;
    olderTab(id: number): "files" | "changes";
    viewed(id: number): Record<string, string>;
    setViewed(id: number, marks: Record<string, string>): void;
    readonly RunPage: FunctionComponent<{ source: string; title: string }>;
}

/**
 * One file parsed from a unified diff or Pi's edit output.
 * @since 1.0.0
 * @experimental
 */
export interface ParsedDiffFile {
    path: string;
    oldPath: string | null;
    kind: "modified" | "added" | "deleted" | "renamed";
    binary: boolean;
    mode: boolean;
    truncated: boolean;
    added: number;
    removed: number;
    hunks: {
        oldStart: number;
        newStart: number;
        oldCount?: number;
        newCount?: number;
        oldEnd: number;
        newEnd: number;
        context: string;
        lines: { type: "ctx" | "add" | "del" | "note"; text: string; old?: number; new?: number }[];
    }[];
}

/**
 * How many context lines a diff shows from each end of each gap, by gap index.
 * @since 1.0.0
 * @experimental
 */
export type DiffExpansion = Record<number, { top: number; bottom: number }>;

/**
 * How this device shows diffs.
 * @since 1.0.0
 * @experimental
 */
export interface DiffPreferences {
    layout: "auto" | "unified" | "split";
    wrap: boolean;
}

/**
 * The app's `core:diff` service for parsing and showing diffs.
 * @since 1.0.0
 * @experimental
 */
export interface DiffService {
    parse(text: string, path?: string): { files: ParsedDiffFile[] };
    fingerprint(text: string): string;
    readonly File: FunctionComponent<{
        file: ParsedDiffFile;
        path?: string;
        version?: string;
        width?: number | null;
        expand?: boolean;
        shown?: DiffExpansion | null;
        onShown?: ((update: (before: DiffExpansion) => DiffExpansion) => void) | null;
        head?: boolean;
        tools?: ComponentChildren;
        viewed?: boolean | null;
        onViewed?: ((viewed: boolean) => void) | null;
        open?: boolean;
        onToggle?: (() => void) | null;
        note?: ComponentChildren;
        onReflow?: () => void;
        loading?: boolean;
        error?: string | null;
    }>;
    prefs(): Readonly<DiffPreferences>;
    setPrefs(patch: Partial<DiffPreferences>): void;
    kept(id: number, path: string, version: string): boolean;
    forget(id: number): void;
}

/**
 * Another way to show files of some types, which the person can choose in the file viewer.
 * @since 1.0.0
 * @experimental
 */
export interface FileViewerSpec {
    /** The viewer's id in the module. */
    id: string;
    /** Its name, for people. */
    title: string;
    /** The file extensions it is for, with no dot: `["csv", "tsv"]`. Matching ignores case. 1 to 32. */
    extensions: string[];
    /** `"text"`: only files that the server reads as text. `"bytes"`: binary files and images too, with `bytes()`. */
    reads: "text" | "bytes";
    /** Draws the file. */
    component: ComponentType<FileViewerProps>;
}

/**
 * The props of a file viewer's `component`.
 * @since 1.0.0
 * @experimental
 */
export interface FileViewerProps {
    readonly pocket: Pocket;
    /** The file, as a frozen copy. A new version of the file is a new object. */
    readonly file: {
        readonly name: string;
        readonly path: string;
        /** Its size in bytes, when known. */
        readonly size: number | null;
        /** The line that the person asked for. */
        readonly line: number | null;
        /** Its text, or null when it is not text. */
        readonly text: string | null;
        /** Whether `text` is only the file's start. */
        readonly truncated: boolean;
    };
    /** Gets the whole file. Rejects when it is too large, or the file closes. */
    readonly bytes: () => Promise<ArrayBuffer>;
    /** The file as the app draws it. */
    readonly BuiltIn: FunctionComponent;
}

/**
 * A source of things to mention with @ in the message box.
 * @since 1.0.0
 * @experimental
 */
export interface MentionSpec {
    /** The source's id in the module. */
    id: string;
    /** Its name, for people. */
    title: string;
    /** The name of one of the app's icons. */
    icon?: string;
    /** An icon of your own: a stroked path in a 24 × 24 box. */
    iconPath?: string;
    /** Finds what matches the words after @. The first 3 items show. `signal` aborts when the words change. */
    search(
        query: string,
        options: { readonly signal: AbortSignal },
    ): readonly MentionItem[] | Promise<readonly MentionItem[]>;
}

/**
 * One thing to mention.
 * @since 1.0.0
 * @experimental
 */
export interface MentionItem {
    /** Its row in the list. */
    label: string;
    /** Short words beside the label. */
    hint?: string;
    /** The text that goes in the message box, on one line: a Markdown link, say. Nothing is sent. */
    text: string;
}

/**
 * What `rail`, `menu`, `launcher`, `page`, `sheet`, `fence`, and `mathInline` return.
 * @since 0.14.0
 */
export interface Added<S> {
    /**
     * Changes some of its fields.
     * @since 0.14.0
     */
    update(patch: Partial<S>): void;
    /**
     * Removes it.
     * @since 0.14.0
     */
    remove(): void;
}

/**
 * Props for the portable components. Use layout and theme values that both hosts understand.
 * @since 1.0.0
 * @experimental
 */
export interface PortableProps {
    children?: ComponentChildren;
    class?: string;
    title?: string;
    style?: string | Record<string, string | number | undefined>;
    role?: string;
    "aria-label"?: string;
    "aria-hidden"?: boolean;
    "aria-expanded"?: boolean;
    "aria-pressed"?: boolean;
    "aria-current"?: string | boolean;
}

/**
 * Components shared by web and Desktop modules. Use `pocket.h` or `pocket.html`.
 * @since 1.0.0
 * @experimental
 */
export interface PortableUI {
    readonly Row: FunctionComponent<PortableProps>;
    readonly Column: FunctionComponent<PortableProps>;
    readonly Text: FunctionComponent<PortableProps>;
    readonly Button: FunctionComponent<
        PortableProps & { disabled?: boolean; onClick?: () => void }
    >;
    readonly Icon: FunctionComponent<{ name: string; size?: number }>;
    readonly Divider: FunctionComponent<PortableProps>;
    readonly Spacer: FunctionComponent<PortableProps>;
    readonly Scroll: FunctionComponent<PortableProps>;
}

/**
 * The props of `pocket.Icon`.
 * @since 0.14.0
 */
export interface IconProps {
    /** Extra CSS class on the icon. @since 1.0.0 @experimental */
    class?: string;
    /** Its `data-part`, for themes. @since 1.0.0 @experimental */
    part?: string;
    /** Stroke width in the 24 × 24 icon. @since 1.0.0 @experimental */
    stroke?: number;
    /**
     * The name of one of the app's icons.
     * @since 0.14.0
     */
    name?: string;
    /**
     * An icon of your own: a stroked path in a 24 × 24 box.
     * @since 0.14.0
     */
    path?: string;
    /**
     * Its width and height, in pixels.
     * @since 0.14.0
     */
    size?: number;
}

/**
 * The props of `pocket.Loader` and `pocket.Spinner`.
 * @since 0.14.0
 */
export interface LoaderProps {
    /**
     * What is loading, in words.
     * @since 0.14.0
     */
    label?: string;
}

/**
 * The props of `pocket.Markdown`.
 * @since 0.14.0
 */
export interface MarkdownProps {
    /**
     * The Markdown to show.
     * @since 0.14.0
     */
    text: string;
    /**
     * `false` for a Markdown file, where a single line break is a space.
     * @since 1.0.0
     * @experimental
     */
    breaks?: boolean;
    /**
     * The folder that the text's relative file links start from.
     * @since 1.0.0
     * @experimental
     */
    base?: string | null;
    /**
     * More classes for its element.
     * @since 1.0.0
     * @experimental
     */
    class?: string;
    /**
     * `false` for text that is still being written: its pages, images, and diffs show as code until it is whole.
     * @since 1.0.0
     * @experimental
     */
    cache?: boolean;
    /**
     * The session that the text's file and image paths are of; the session in view when left out. The server checks who
     * can read them.
     * @since 1.0.0
     * @experimental
     */
    conversationId?: number | null;
}

/**
 * The props of a `pocket.fence` component.
 * @since 0.28.0
 * @experimental
 */
export interface FenceProps {
    /** The code text from the fence. */
    source: string;
    /** The language label from the fence. */
    lang: string;
    /** Whether the Markdown is still streaming. */
    streaming: boolean;
}

/**
 * The app's inline confirmation. Only the module's callbacks run; this does not answer an approval.
 * @since 1.0.0
 * @experimental
 */
export interface ConfirmProps {
    open?: boolean;
    title: string;
    text: string;
    yes: string;
    onNo(): void;
    onYes(): void | Promise<void>;
}

/**
 * The props of `pocket.Switch`.
 * @since 0.14.0
 */
export interface SwitchProps {
    /**
     * Whether it is on.
     * @since 0.14.0
     */
    on: boolean;
    /**
     * Its name, for screen readers.
     * @since 0.14.0
     */
    label: string;
    /**
     * Runs when a person turns it.
     * @since 0.14.0
     */
    onChange: () => void;
    /**
     * Whether it cannot be turned now.
     * @since 0.14.0
     */
    disabled?: boolean;
}

/**
 * What `pocket.pip.ask` answers. It does not throw when PiP is not there: `reason` tells why nothing happened. `sent` is
 * false when the text waits in PiP's message box.
 * @since 0.26.0
 * @experimental
 */
export type PipAskResult = { ok: true; sent: boolean } | { ok: false; reason: string };

/**
 * The part of `pocket` that talks to PiP.
 * @since 0.26.0
 * @experimental
 */
export interface PipApi {
    /**
     * Gives PiP text as the person's own message. By default it opens PiP and puts the text in its message box, after
     * what is there, for the person to read, edit, and send. With `send: true` it sends the text at once, but only just
     * after the person tapped or pressed a key: one tap serves for 5 seconds and for one send. The text starts with the
     * module's title, so the person and PiP see where it came from. It resolves with `{ ok: false, reason }` when the
     * person has no PiP, and when `send` has no tap to use. Text that is empty or past 100,000 characters throws.
     * @since 0.26.0
     * @experimental
     */
    ask(text: string, options?: { send?: boolean }): Promise<PipAskResult>;
}

/**
 * The app's API for a browser module: the argument of its default export.
 * @since 0.14.0
 */
export interface Pocket {
    /**
     * The version of the extension API.
     * @since 0.14.0
     */
    readonly version: number;
    /**
     * The connected server's Pi Pocket package version; undefined with a server older than 0.16.0.
     * @since 0.16.0
     */
    readonly pocketVersion: string | undefined;
    /**
     * The module's name.
     * @since 0.14.0
     */
    readonly module: string;
    /**
     * The module's title.
     * @since 0.14.0
     */
    readonly title: string;
    /**
     * Which host draws this module. This is not the server's `Host` and grants no permissions.
     * @since 1.0.0
     * @experimental
     */
    readonly host: { readonly runtime: "web" | "desktop" };
    /**
     * The portable components.
     * @since 1.0.0
     * @experimental
     */
    readonly ui: PortableUI;
    /**
     * The app's Preact `h`.
     * @since 0.14.0
     */
    readonly h: typeof h;
    /**
     * The app's htm, bound to its Preact.
     * @since 0.14.0
     */
    html(strings: TemplateStringsArray, ...values: unknown[]): VNode | VNode[];
    /**
     * The app's Preact `Fragment`.
     * @since 0.14.0
     */
    readonly Fragment: typeof Fragment;
    /**
     * Preact's `useState`.
     * @since 0.14.0
     */
    readonly useState: typeof useState;
    /**
     * Preact's `useEffect`.
     * @since 0.14.0
     */
    readonly useEffect: typeof useEffect;
    /**
     * Preact's `useLayoutEffect`.
     * @since 0.14.0
     */
    readonly useLayoutEffect: typeof useLayoutEffect;
    /**
     * Preact's `useRef`.
     * @since 0.14.0
     */
    readonly useRef: typeof useRef;
    /**
     * Preact's `useMemo`.
     * @since 0.14.0
     */
    readonly useMemo: typeof useMemo;
    /**
     * Preact's `useCallback`.
     * @since 0.14.0
     */
    readonly useCallback: typeof useCallback;
    /**
     * Preact's `useReducer`.
     * @since 0.14.0
     */
    readonly useReducer: typeof useReducer;
    /**
     * One of the app's icons, or an icon of your own.
     * @since 0.14.0
     */
    readonly Icon: FunctionComponent<IconProps>;
    /**
     * The app's spinner.
     * @since 0.14.0
     */
    readonly Spinner: FunctionComponent<LoaderProps>;
    /**
     * The app's spinner with a line of text.
     * @since 0.14.0
     */
    readonly Loader: FunctionComponent<LoaderProps>;
    /**
     * Markdown, cleaned as the app cleans Pi's replies.
     * @since 0.14.0
     */
    readonly Markdown: FunctionComponent<MarkdownProps>;
    /**
     * The app's on and off switch.
     * @since 0.14.0
     */
    readonly Switch: FunctionComponent<SwitchProps>;
    /**
     * An inline question with Keep it and an action of the module's own. It grants no permission.
     * @since 1.0.0
     * @experimental
     */
    readonly Confirm: FunctionComponent<ConfirmProps>;
    /**
     * HTML drawn as a page, with its scripts off.
     * @since 1.0.0
     * @experimental
     */
    readonly HtmlPreview: FunctionComponent<{ source: string; title?: string }>;
    /**
     * Text with the letters at `hits` (indexes) marked.
     * @since 1.0.0
     * @experimental
     */
    readonly Marked: FunctionComponent<{ text: string; hits?: readonly number[] }>;
    /**
     * A tile of the app's places: an icon with a count or a dot, and a label.
     * @since 1.0.0
     * @experimental
     */
    readonly PlaceTile: FunctionComponent<PlaceTileProps>;
    /**
     * The bar that a `useSlide` box draws.
     * @since 1.0.0
     * @experimental
     */
    readonly Slide: FunctionComponent<{
        box: { at: number; size: number; instant: boolean } | null;
        axis?: "x" | "y";
    }>;
    /**
     * A hook: while `open` is true, back calls `close`, which must make `open` false.
     * @since 1.0.0
     * @experimental
     */
    useBack(open: boolean, close: () => void): void;
    /**
     * A hook: keeps a value for `ms` after it goes, so that it can animate out. Gives the value, and whether it leaves.
     * @since 1.0.0
     * @experimental
     */
    usePresence<T>(value: T | null | undefined, ms?: number): [T | null, boolean];
    /**
     * A ref for a vertical scroller. Its `data-more` says `up`, `down` or `both` until it all fits.
     * @since 1.0.0
     * @experimental
     */
    useScrollMore(): (element: HTMLElement | null) => void;
    /**
     * A hook: where the element that matches `selector` stands in `ref`, for `Slide`. Measured again when `key` changes.
     * @since 1.0.0
     * @experimental
     */
    useSlide(
        ref: { readonly current: Element | null },
        selector: string,
        axis?: "x" | "y",
        key?: unknown,
    ): { at: number; size: number; instant: boolean } | null;
    /**
     * Drags an element's width from a `pointerdown`. `done` gets the width when the pointer lets go.
     * @since 1.0.0
     * @experimental
     */
    dragWidth(
        event: PointerEvent,
        options: {
            element: HTMLElement;
            property: string;
            widthAt(event: PointerEvent): number;
            done(width: number): void;
        },
    ): void;
    /**
     * Whether panels stand beside the conversation now. In a narrower window they cover it.
     * @since 1.0.0
     * @experimental
     */
    panelsBeside(): boolean;
    /**
     * Lines of code in the app's colors, one node for each line.
     * @since 1.0.0
     * @experimental
     */
    highlight(lines: readonly string[], lang: string): VNode[];
    /**
     * How long ago a time (ms since the epoch) was, as the app says it: "just now", "5 minutes ago", "3 hours ago",
     * "2 days ago".
     * @since 0.32.0
     * @experimental
     */
    formatAgo(at: number): string;
    /**
     * A span of time in ms, short, as the app shows it: "18s", "2m 04s", "1h 02m".
     * @since 0.32.0
     * @experimental
     */
    formatDuration(ms: number): string;
    /**
     * The person who uses this tab, or null before sign-in.
     * @since 0.14.0
     */
    me(): Person | null;
    /**
     * The id of the session that this tab shows, a number as in its address (`/s/12`), or null.
     * @since 0.14.0
     */
    conversationId(): number | null;
    /**
     * Opens a conversation through normal navigation. The server still checks access. With `options.artifact`, it then
     * opens the app's viewer on that artifact of the conversation (at `options.version`, a positive integer, or the
     * latest). It does not say whether the artifact exists: a missing one fails as in the Artifacts sheet. A bad
     * `artifact` or `version` is ignored. With `options.dictate` (since 0.32.0, experimental), it then starts dictation
     * in the session's message box once the box shows; a notice says when it cannot.
     * @since 0.16.0
     */
    openConversation(
        id: number | string,
        options?: { artifact?: string; version?: number; dictate?: boolean },
    ): void;
    /**
     * Goes home as the app's own Home does, from a session, a page, or a board: the page closes, drafts stay, and Back
     * works as usual. A version of the module that is gone goes nowhere.
     * @since 1.0.0
     * @experimental
     */
    openHome(): void;
    /**
     * Hears which session the tab shows: the listener gets its id, or null, now and on each change. Returns how to stop.
     * @since 0.20.0
     * @experimental
     */
    onConversation(listener: (conversationId: number | null) => void): () => void;
    /**
     * Reads a page of the people's messages in the session the tab shows, oldest first.
     * @since 0.20.0
     * @experimental
     */
    messages(options?: MessagesOptions): Promise<MessagePage>;
    /**
     * Scrolls the transcript to a message, loading earlier entries first when needed. Resolves whether it shows.
     * @since 0.20.0
     * @experimental
     */
    reveal(id: string): Promise<boolean>;
    /**
     * How this browser shows one of this module's inputs (`web.presentEntry` on the server). `kind` is
     * `x.<module>.<name>`. `open` shows the message, `folded` one line, and `hidden` keeps the turn without
     * the text until Find. The same mode again changes nothing. The choice stays in this browser, and a person
     * can change it on any of those rows.
     * @since 0.28.0
     * @experimental
     */
    entryPresentation(kind: string, mode: "open" | "folded" | "hidden"): void;
    /**
     * This browser's choice for one of this module's inputs, or undefined when there is none yet (the rows are
     * folded then). Set a mode only when there is none, so a person's choice stays theirs.
     * @since 0.28.0
     * @experimental
     */
    entryPresentation(kind: string): "open" | "folded" | "hidden" | undefined;
    /**
     * Calls one of the module's routes: a GET without `body`, a POST with it.
     * @since 0.14.0
     */
    api<T = unknown>(
        path: string,
        body?: object,
        options?: { method?: WebMethod; signal?: AbortSignal },
    ): Promise<T>;
    /**
     * Listens for an event that the module sends. Returns a function that stops it.
     * @since 0.14.0
     */
    on<T = unknown>(event: string, run: (data: T) => void): () => void;
    /**
     * The module's settings as the person in this tab may read them. A secret's value is left out: `set` says whether it is set.
     * @since 0.22.0
     * @experimental
     */
    settings(): Promise<{
        fields: SettingField[];
        values: Record<string, SettingValue | null>;
        set: string[];
    }>;
    /**
     * Calls `run` when the owner changes the module's settings. Returns a function that stops it.
     * @since 0.22.0
     * @experimental
     */
    onSettings(run: () => void): () => void;
    /**
     * Reads this person's preferences, or changes the given fields and returns the result. Null resets a field.
     * @since 1.0.0
     * @experimental
     */
    preferences(change?: Record<string, SettingValue | null>): Promise<{
        fields: SettingField[];
        values: Record<string, SettingValue | null>;
        set: string[];
    }>;
    /**
     * Calls `run` when this person's preferences change. Returns a function that stops it.
     * @since 1.0.0
     * @experimental
     */
    onPreferences(run: () => void): () => void;
    /**
     * Opens the host sharing sheet for an owner (one row) or for the visible groups and places (omit row).
     * `label` is optional plain text for this sheet only. The row id, not the label, selects the record.
     * Omit `conversationId` only for app-scoped collections. Returns false when the sheet cannot open.
     * @since 1.0.0
     * @experimental
     */
    shareRecord(target: {
        collection: string;
        row?: string;
        label?: string;
        conversationId?: number;
    }): boolean;
    /**
     * Live GET of this module's own route. Watch every collection it uses, including linked targets.
     * @since 1.0.0
     * @experimental
     */
    useRecordQuery<T = unknown>(
        path: string,
        targets: readonly Parameters<Pocket["onRecords"]>[0][],
    ): {
        loading: boolean;
        data?: T;
        error?: Error;
        refresh(): void;
    };
    /**
     * Calls `listener` when visible changes occur in a managed record collection, or when a watched
     * provider changes. Omit module for this module, or name a provider or cap:<name>. Omit conversationId
     * for app scope. Carries no row data, ids or totals. Returns a function that stops it.
     * @since 1.0.0
     * @experimental
     */
    onRecords(
        target: { module?: string; collection: string; conversationId?: number },
        listener: () => void,
    ): () => void;
    /**
     * Keeps a record query live: `onChange` gets the first result, then each change as the host applies it (inserts,
     * patches, removals), and `error` when access ends. Present only while the depth feature
     * `recordsV2` is on: check that it is there. The host stops it when this version of the module goes away.
     * @since 1.0.0
     * @experimental
     */
    watchQuery?<F = RecordValues>(
        target: {
            module?: string;
            collection: string;
            conversationId?: number;
            query: RecordQueryV2<F>;
        },
        onChange: (current: RecordQueryResultV2<F> | undefined, error?: Error) => void,
    ): PocketQueryWatchHandle<F>;
    /**
     * Reads of this module's tables that its manifest's `browser.reads` declares, as this tab's person: a table with no
     * row grants only in the owner's own tabs. A member that this Pi Pocket cannot give rejects (or throws) with
     * `feature_unavailable`. A setup that awaits a read is refused.
     * @since unreleased
     * @experimental
     */
    readonly data: PocketData;
    /**
     * Called initially, on a sharing invalidation for this account and on a connection change. No
     * roster data. Clear stale facts; if online, read through your route. Returns how to stop.
     * @since 1.0.0
     * @experimental
     */
    onSharing(listener: (online: boolean) => void): () => void;
    /**
     * Shows a notice, as the app's own.
     * @since 0.14.0
     */
    notify(level: NoticeLevel, message: string): void;
    /**
     * Adds a button on the rail.
     * @since 0.14.0
     */
    rail(spec: RailSpec): Added<RailSpec>;
    /**
     * Adds a tile among the session's places. A panel has one of its own.
     * @since 1.0.0
     * @experimental
     */
    place(spec: PlaceSpec): Added<PlaceSpec>;
    /**
     * Defines a place that other modules contribute to. Its full name is `<module>.<id>`.
     * @since 1.0.0
     * @experimental
     */
    definePoint<P extends object = object, D = unknown>(
        id: string,
        spec: PointSpec<P, D>,
    ): Added<PointSpec<P, D>> & {
        readonly id: string;
        readonly Component: FunctionComponent<
            P & { fallback?: ComponentChildren; forKey?: string }
        >;
    };
    /**
     * Contributes to a point: another module's (`<module>.<id>`), or one of the app's own views (`home`). It waits for a
     * point that is not there yet.
     * @since 1.0.0
     * @experimental
     */
    contribute(
        point: "screen:core:sheet:session",
        spec: SessionMenuBehavior,
    ): Added<SessionMenuBehavior>;
    contribute<Name extends keyof PointMap>(
        point: Name,
        spec: PointMap[Name],
    ): Added<PointMap[Name]>;
    contribute<P extends object = object, D = unknown, I = unknown>(
        point: string,
        spec: ContributionSpec<P, D, I>,
    ): Added<ContributionSpec<P, D, I>>;
    /**
     * Adds something beside the body, or beside each row, of each screen that it names, whoever draws them. Other modules can add theirs.
     * It shows on a screen where the person chose it.
     * @since 1.0.0
     * @experimental
     */
    layer<S = ScreenBody>(spec: LayerSpec<S>): Added<LayerSpec<S>>;
    /**
     * The contract of a screen that a module here publishes now, such as `screen:tasks:page:tasks`, or null. No live data.
     * @since 1.0.0
     * @experimental
     */
    screen(target: string): ScreenContract | null;
    /**
     * A hook: what a point holds now. A component for a `slot`, an array for a `list`, a `KeyedPoint` for a `keyed` one, and
     * null when no module defines it. Give the shape you expect as the type.
     * @since 1.0.0
     * @experimental
     */
    usePoint<T = unknown>(point: string): T | null;
    /**
     * Offers other modules a service, one for each module. It counts from when the module is set up.
     * @since 1.0.0
     * @experimental
     */
    provide(service: object): void;
    /**
     * What a module offers now, or the app through a `core:` service. Undefined when it does not run. Do not keep it.
     * @since 1.0.0
     * @experimental
     */
    use(service: "core:sessions"): SessionsService;
    use(service: "core:files"): FilesService;
    use(service: "core:diff"): DiffService;
    use(service: "core:artifacts"): ArtifactsService;
    use(service: "core:home"): HomeService;
    use(service: "core:session-list"): SessionListService;
    use(service: "core:automations"): AutomationService;
    use(service: "core:media"): MediaService;
    use(service: "core:boards"): BoardsService;
    use(service: "core:peeks"): PeeksService;
    use(service: "core:pip"): PipService;
    use(service: "core:plan"): PlanService;
    use(service: "core:goals"): GoalsService;
    use(service: "core:memory"): MemoryService;
    use<T extends object = object>(service: string): T | undefined;
    /**
     * Calls `run` when a service comes, changes, or goes. Returns how to stop.
     * @since 1.0.0
     * @experimental
     */
    onService(service: string, run: () => void): () => void;
    /**
     * Look up an exact version of another browser module's `pocketService`, not a core service.
     * @since 1.0.0
     * @experimental
     */
    resolveService<
        Name extends string,
        Version extends number,
        Methods extends { [M in keyof Methods]: ServiceMethod },
    >(
        module: Name,
        version: Version,
        methods: ServiceNames<Methods>,
    ): ServiceResolution<Methods>;
    /**
     * Offers a replacement for one view. Only the person can select it. Missing or failed views use the built-in.
     * @since 1.0.0
     * @experimental
     */
    view<S extends ViewSlot>(spec: ViewSpec<S>): Added<Pick<ViewSpec<S>, "title" | "component">>;
    /**
     * Adds a row in the menu.
     * @since 0.14.0
     */
    menu(spec: MenuSpec): Added<MenuSpec>;
    /**
     * Adds an action in the launcher.
     * @since 0.14.0
     */
    launcher(spec: LauncherSpec): Added<LauncherSpec>;
    /**
     * Adds a page.
     * @since 0.14.0
     */
    page(spec: PageSpec): Added<PageSpec>;
    /**
     * Adds a sheet.
     * @since 0.14.0
     */
    sheet<P extends object = object>(spec: SheetSpec<P>): Added<SheetSpec<P>>;
    /**
     * Adds a panel beside the conversation, with a button in the top bar and in the places.
     * @since 0.19.0
     * @experimental
     */
    panel(spec: PanelSpec): Added<PanelSpec>;
    /**
     * Adds an item in the status line under the message box.
     * @since 0.19.0
     * @experimental
     */
    status(spec: StatusSpec): Added<StatusSpec>;
    /**
     * Adds a button in the top bar.
     * @since 0.19.0
     * @experimental
     */
    topbar(spec: TopbarSpec): Added<TopbarSpec>;
    /**
     * Adds a button on the left of the message box's row.
     * @since 0.19.0
     * @experimental
     */
    composerButton(spec: ComposerButtonSpec): Added<ComposerButtonSpec>;
    /**
     * Adds an action under Pi's answers.
     * @since 0.19.0
     * @experimental
     */
    replyAction(spec: ReplyActionSpec): Added<ReplyActionSpec>;
    /**
     * Adds chips under the titles of rows in the session list.
     * @since 0.20.0
     * @experimental
     */
    sessionChips(spec: SessionChipsSpec): Added<SessionChipsSpec>;
    /**
     * Adds an action on sessions: in a row's sheet on a touch screen, and in the bar for selected sessions.
     * @since 0.20.0
     * @experimental
     */
    sessionAction(spec: SessionActionSpec): Added<SessionActionSpec>;
    /**
     * Adds a filter button beside the session search (the first 3 show). While its `match` is set, the list shows only what it keeps.
     * @since 0.20.0
     * @experimental
     */
    sessionFilter(spec: SessionFilterSpec): Added<SessionFilterSpec>;
    /**
     * Adds words that find sessions in the session list's search and the launcher.
     * @since 0.20.0
     * @experimental
     */
    sessionSearch(spec: SessionSearchSpec): Added<SessionSearchSpec>;
    /**
     * Adds a key in the message boxes, the session's and PiP's, before the box's own keys.
     * @since 0.20.0
     * @experimental
     */
    composerKey(spec: ComposerKeySpec): Added<ComposerKeySpec>;
    /**
     * Gives the mic a recognizer of the module's, in place of the browser's speech recognition.
     * @since 0.32.0
     * @experimental
     */
    dictation(spec: DictationSpec): Added<DictationSpec>;
    /**
     * Registers a speech provider for spoken replies in Assistant mode.
     * @since 0.32.0
     * @experimental
     */
    speech(spec: SpeechSpec): Added<SpeechSpec>;
    /**
     * Offers another way to show files of some types. Only the person can choose it over the app's own view.
     * @since 1.0.0
     * @experimental
     */
    fileViewer(spec: FileViewerSpec): Added<FileViewerSpec>;
    /**
     * Adds a source to the @ list of the message box.
     * @since 1.0.0
     * @experimental
     */
    mention(spec: MentionSpec): Added<MentionSpec>;
    /**
     * Draws matching code fences with a Preact component.
     * @since 0.28.0
     * @experimental
     */
    fence(spec: FenceSpec): Added<FenceSpec>;
    /**
     * Draws a component of surfaces (Pi's cards) that the module registered with `web.surfaceComponent`.
     * Without this module in a browser, the card shows the component's text.
     * @since 0.31.0
     * @experimental
     */
    surfaceComponent(spec: SurfaceRenderSpec): Added<SurfaceRenderSpec>;
    /**
     * Sets the inline and display math renderer.
     * @since 0.28.0
     * @experimental
     */
    mathInline(spec: MathInlineSpec): Added<MathInlineSpec>;
    /**
     * Puts text into the message box, after what is there, for the person to send. It never sends. With
     * `mention: true` (experimental since 1.0.0), the text is a file mention, as the Files panel puts one.
     * @since 0.19.0
     * @experimental
     */
    insertText(text: string, options?: { inline?: boolean; mention?: boolean }): void;
    /**
     * Gives text to the person's PiP, their assistant.
     * @since 0.26.0
     * @experimental
     */
    readonly pip: PipApi;
    /**
     * Hides or reorders a slot's items, the app's own too. A person's own choices in Appearance → Layout win.
     * @since 0.19.0
     * @experimental
     */
    arrange(slot: SlotName, arrangement: Arrangement): { remove(): void };
    /**
     * Sets how the calls of one of the module's tools show.
     * @since 0.14.0
     */
    toolCall<A = Record<string, unknown>>(spec: ToolCallSpec<A>): { remove(): void };
    /**
     * Opens one of the module's pages.
     * @since 0.14.0
     */
    openPage(id: string, options?: { piece?: string; replace?: boolean }): void;
    /**
     * The module's own addressable page at Home or the current session. Never put private data in a piece.
     * @since 1.0.0
     * @experimental
     */
    pageHref(id: string, piece?: string): string;
    /**
     * Closes the module's page that shows.
     * @since 0.14.0
     */
    closePage(): void;
    /**
     * Opens one of the module's sheets. Its component gets `props`.
     * @since 0.14.0
     */
    openSheet(id: string, props?: object): void;
    /**
     * Closes the module's sheet that shows.
     * @since 0.14.0
     */
    closeSheet(): void;
    /**
     * Opens one of the module's panels. It takes the place of the panel that shows.
     * @since 0.19.0
     * @experimental
     */
    openPanel(id: string): void;
    /**
     * Closes the module's panel that shows.
     * @since 0.19.0
     * @experimental
     */
    closePanel(): void;
    /**
     * Whether this module’s panel is selected.
     * @since 1.0.0
     * @experimental
     */
    isPanelOpen(id: string): boolean;
    /**
     * A launcher action’s current key as a tooltip suffix, or an empty string. Give its local id.
     * @since 1.0.0
     * @experimental
     */
    keyHint(id: string): string;
    /**
     * Whether to leave the key to the app instead of forwarding it to a remote page.
     * @since 1.0.0
     * @experimental
     */
    reservedKey(event: KeyboardEvent): boolean;
    /**
     * Loads a stylesheet from the browser module's folder. The promise (experimental since 1.0.0) is true once the
     * stylesheet applies, and false when it does not load or this version of the module goes first. It never rejects.
     * @since 0.14.0
     */
    style(path: string): Promise<boolean>;
    /**
     * Runs `dispose` when this version of the browser module goes.
     * @since 0.14.0
     */
    onDispose(dispose: () => void): void;
}
