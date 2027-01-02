/**
 * The `PocketHost` that `PocketApp` gives every extension module: its parts, and functions over the app. `PocketApp.#open`
 * builds it once, after the registry and before the extension loader.
 */
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ConversationId, Registry } from "@earendil-works/pi-durable";
import { agentEnvChanges } from "../agent-env.ts";
import type { PocketApp } from "../app.ts";
import { classifyThrough } from "../classify.ts";
import { agentRunsFor, linkedSessionsFor } from "./agents-api.ts";
import { toolApprovalsFor } from "../extension-approvals.ts";
import { TurnsDoc } from "../docs.ts";
import { ask, browserFor } from "../extension-points.ts";
import { mayUse } from "../extension-web.ts";
import { defang, quoted } from "../fence.ts";
import { folders } from "../folders.ts";
import type { ModelRequestShaper, PocketHost } from "../host.ts";
import type { InboxDelivery } from "../inbox.ts";
import { modelInfo, resolveModel, THINKING_LEVELS } from "../models.ts";
import { relayApi } from "./relay-api.ts";
import { ownerOnlySession } from "./owner-input.ts";
import { cardsApi } from "./cards-api.ts";
import { assertCanShowCard } from "../team-tool-policy.ts";
import { pendingApprovalsFor } from "../pending-approvals.ts";
import { createPublicFetch } from "../public-fetch.ts";
import { BUILT_IN_TOOLS } from "../reload.ts";
import { canPrepare } from "../group-registry.ts";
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
} from "../surfaces/relay.ts";
import { artifactsFor } from "./artifacts-api.ts";
import { creationAccess } from "./creation-access.ts";
import { designFor, guideFor } from "./design-api.ts";
import { widgetsFor } from "./widgets-api.ts";
import { pocketVersion } from "../versions.ts";
import { installOnnxRuntime } from "./local-models-api.ts";
import { messageActions } from "./messages-api.ts";
import { galleryApi } from "./gallery-api.ts";
import { goalsApi } from "./goals-api.ts";
import { requireLiveTask } from "./live-task.ts";
import { memoryApi } from "./memory-api.ts";
import { sessionCleanupApi } from "./session-cleanup-api.ts";
import { transcriptRecallApi } from "./transcript-recall-api.ts";
import { updatesApi } from "./updates-api.ts";
import { backgroundApi } from "./background-api.ts";
import { browserForCall } from "./browser-api.ts";
import { guardApi } from "./guard-api.ts";
import { nativeAddonLoader } from "../dep-native.ts";

/** A Design session outlives the route scope. Check its creator again, including after the turn lookup. */
export async function canDriveDesign(
    app: PocketApp,
    id: ConversationId,
    personId: string,
): Promise<boolean> {
    const current = () => {
        const user = app.steeringUser(id, personId);
        const meta = app.sessionMeta(id);

        return user !== undefined &&
            mayUse(user, "steer") &&
            meta !== undefined &&
            meta.pip === undefined
            ? user
            : undefined;
    };

    const user = current();

    if (user === undefined) {
        return false;
    }

    try {
        await app.requireDriver(id, user);

        return current() !== undefined;
    } catch {
        return false;
    }
}

/** What the host needs of the app's private state, which `PocketApp` passes in. */
export type HostAccess = {
    /** The app's own list of request shapers: the host adds to it and takes from it. */
    shapers: ModelRequestShaper[];
    /** Read on each `ask`: `#recover` sets it after the host is made. */
    restoredThrough: () => number;
};

export function createPocketHost(
    app: PocketApp,
    registry: Registry,
    internal: HostAccess,
): PocketHost {
    const creation = creationAccess(app);
    const fetchPublic = createPublicFetch();
    const agentDir = getAgentDir();
    const trustFile = join(agentDir, "trust.json");
    let trusted: number | undefined;

    return {
        guard: guardApi(app),
        approvals: toolApprovalsFor(app),
        pendingApprovals: pendingApprovalsFor(app),
        agentDir,
        dataDir: app.dataDir,
        pocketVersion: pocketVersion(),
        runtimeFacts: () => app.runtimeFacts(),
        modelInfo: (spec) => modelInfo(app.models, spec),
        skillPaths: () => {
            try {
                return app.settings.getSkillPaths();
            } catch {
                return [];
            }
        },
        skills: (cwd) => app.skills(cwd),
        projectPrompt: (conversationId, cwd, signal) =>
            app.projectPrompt(conversationId, cwd, signal),
        trustRevision: async () => {
            const revision = await folders.read(agentDir, "trustChanged", trustFile);

            // Changed by Pi's own CLI, too: an answer from before it may have skills that are not trusted now.
            if (trusted !== undefined && revision !== trusted) {
                folders.changed();
            }

            trusted = revision;

            return revision;
        },
        resolveModel: (spec) => resolveModel(app.models, spec, app.signInNeeded),
        subagentModels: () => app.config.subagentModels,
        modelProblem: (ref, fresh) => app.providers.problem(ref, fresh),
        classifierModel: () => app.config.classifierModel,
        classify: ((request: Parameters<PocketHost["classify"]>[0], signal?: AbortSignal) =>
            classifyThrough(
                app.models,
                request,
                app.config.classifierModel,
                app.localClassifier,
                signal,
            )) as PocketHost["classify"],
        installOnnxRuntime: (request, install) => installOnnxRuntime(app, request, install),
        registerModelProvider: (provider, config) => app.modelProviders.register(provider, config),
        registerNativeProvider: (provider, options) =>
            app.modelProviders.registerNative(provider, options),
        reportUsage: (provider, limits) => app.modelProviders.reportUsage(provider, limits),
        requestPlace: (sessionId) => app.modelProviders.place(sessionId),
        agentEnv: (env) => ({ ...env, ...agentEnvChanges(env) }),
        registerWorkspaceProvider: (scheme, provider) =>
            app.registerWorkspaceProvider(scheme, provider),
        shapeModelRequests: (shape) => {
            internal.shapers.push(shape);

            return () => {
                const index = internal.shapers.indexOf(shape);

                if (index >= 0) {
                    internal.shapers.splice(index, 1);
                }
            };
        },
        fetchPublic,
        requesterOf: (conversationId) => app.attribution.requesterOf(conversationId),
        roleOf: (personId) => app.config.userById(personId)?.role,
        ownerOnlySession: (id) => ownerOnlySession(app, id),
        canSteer: (id, personId) => app.steeringUser(id, personId) !== undefined,
        canDrive: async (tx, id, personId) => {
            const turns = await tx.doc(TurnsDoc, app.rootOf(id));

            return (
                app.steeringUser(id, personId) !== undefined &&
                (turns.on !== true || turns.driver === personId)
            );
        },
        isBuiltInTool: (name) => BUILT_IN_TOOLS.has(name),
        canDraftPlan: (id) => {
            const session = app.sessionMeta(id);

            return (
                session !== undefined &&
                session.pip === undefined &&
                !app.freehand &&
                app.linkedSessions.role(id) === "lead"
            );
        },
        on: (event, listener) => app.events.on(event, listener),
        ask: (request, askContext) => ask(app, request, askContext, internal.restoredThrough()),
        hide: (value) => app.hidden.add(value),
        commandEnv: (provider) => app.commandEnvs.add(provider),
        annotateTurns: (name, annotate) => app.turnNotes.add(name, annotate),
        browser: (conversationId, options) =>
            app.isIsolatedConversation(conversationId)
                ? Promise.resolve(undefined)
                : browserFor(
                      app.browsers,
                      () => app.browserOn(),
                      Number(conversationId),
                      options?.open === true,
                  ),
        notice: (level, message, conversationId) => app.notice(level, message, conversationId),
        agentRuns: agentRunsFor(app),
        redactHidden: (text, id) => app.hidden.replace(text, id),
        heldBack: (conversationId) => app.spend.heldBack(conversationId),
        inbox: Object.freeze({
            deliver: (target: ConversationId, delivery: InboxDelivery) =>
                app.inbox.deliver(target, delivery),
            deliverCurrent: (
                target: ConversationId,
                delivery: InboxDelivery,
                checkCurrent: () => void,
            ) => app.inbox.deliver(target, delivery, checkCurrent),
        }),
        onLimitsChanged: (listener) => app.spend.onLimitsChanged(listener),
        linkedSessions: linkedSessionsFor(app),
        sessions: app.extensionSessions,
        compaction: app.extensionCompaction,
        cwdOf: (conversationId) => app.cwdOf(conversationId),
        ...messageActions(app, registry),
        widgets: widgetsFor(app),
        artifacts: artifactsFor(creation),
        design: designFor(
            creation,
            { fetchPublic },
            (id, by) => canDriveDesign(app, id, by),
            guideFor(app),
        ),
        sessionCleanup: sessionCleanupApi(app),
        background: backgroundApi(app),
        browserForCall: (call, options, context) => browserForCall(app, call, options, context),
        goals: goalsApi(app),
        memory: memoryApi(app),
        applyCustomization: async (change, call, context) => {
            await requireLiveTask(app, call, context);

            return app.customizations.apply(change, call, context);
        },
        checkExtension: async (file, call, context) => {
            await requireLiveTask(app, call, context);

            return app.customizations.check(file, call, context);
        },
        stageExtension: async (file, action, call, context, summary, id, transformation) => {
            await requireLiveTask(app, call, context);

            return app.customizations.stage(
                file,
                action,
                call,
                context,
                summary,
                id,
                transformation,
            );
        },
        manageExtensions: async (action, target, call, context) => {
            await requireLiveTask(app, call, context);

            return app.customizations.manage(action, target, call, context);
        },
        npmExtension: async (spec, action, call, context, transformation) => {
            await requireLiveTask(app, call, context);

            return app.customizations.npm(spec, action, call, context, transformation);
        },
        ...(!canPrepare(registry)
            ? {}
            : {
                  stageGroup: async (target, action, call, context, summary) => {
                      await requireLiveTask(app, call, context);

                      return app.customizations.stageGroup(target, action, call, context, summary);
                  },
                  changeApp: async (input, call, context) => {
                      await requireLiveTask(app, call, context);

                      return app.customizations.changeApp(input, call, context);
                  },
              }),
        transcriptRecall: transcriptRecallApi(app),
        cards: cardsApi({
            get harness() {
                return app.harness;
            },
            now: () => app.now(),
            requesterOf: (id) => app.attribution.requesterOf(id),
            canSteer: (id, by) => app.steeringUser(id, by) !== undefined,
            assertCanShowCard: (id) => assertCanShowCard(app, id),
        }),
        relay: relayApi(app, {
            prepare: (id: ConversationId, surface: string, where: SurfaceWhere) =>
                prepareRelay(app, id, surface, where),
            confirm: (
                id: ConversationId,
                surface: string,
                prepared: PreparedRelay,
                receipt: RelayReceipt,
                isCurrent: () => boolean,
            ) => recordSent(app, id, surface, prepared, receipt, isCurrent),
            echoed: (id: ConversationId, surface: string, messageId: string, echo: RelayEcho) =>
                recordEcho(app, id, surface, messageId, echo),
            fromRelay: (id: ConversationId, message: RelayMessage) => fromRelay(app, id, message),
        }),
        gallery: galleryApi(app),
        updates: updatesApi(app),
        text: Object.freeze({ quoted, defang }),
        thinkingLevels: THINKING_LEVELS,
        toolNames: () =>
            registry
                .snapshot()
                .tools()
                .map(({ tool }) => tool.name),
        folderPlaces: Object.freeze({
            folder: (root: string, folder?: string) =>
                folders.read(root, "folderInside", root, folder),
            file: (root: string, path: string) => folders.read(root, "filePlace", root, path),
        }),
        // Depth members (`depth-flags.ts`): absent while their flags are off, as in 1.0.0-beta.3.
        ...(app.depth.depBuilder !== undefined && {
            loadNativeAddon: nativeAddonLoader(app),
            buildExtension: (async (spec, action, call, context) => {
                await requireLiveTask(app, call, context);

                return app.customizations.build(spec, action, call, context);
            }) satisfies NonNullable<PocketHost["buildExtension"]>,
        }),
        ...(app.depth.knots !== undefined && { knots: app.depth.knots.api }),
    };
}
