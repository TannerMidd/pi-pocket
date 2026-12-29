/**
 * The `PocketHost` that `PocketApp` gives every extension module: its parts, and functions over the app. `PocketApp.#open`
 * builds it once, after the registry and before the extension loader.
 */
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ConversationId, Registry } from "@earendil-works/pi-durable";
import { agentEnvChanges } from "../agent-env.ts";
import type { PocketApp } from "../app.ts";
import { classifyThrough } from "../classify.ts";
import { agentRunsFor, linkedSessionsFor } from "./agents-api.ts";
import { toolApprovalsFor } from "../extension-approvals.ts";
import { ask, browserFor } from "../extension-points.ts";
import { mayUse } from "../extension-web.ts";
import { defang, quoted } from "../fence.ts";
import type { ModelRequestShaper, PocketHost } from "../host.ts";
import type { InboxDelivery } from "../inbox.ts";
import { readJobSupervision } from "../job-supervision.ts";
import { modelInfo, resolveModel, THINKING_LEVELS } from "../models.ts";
import { relayApi } from "./relay-api.ts";
import { cardsApi } from "./cards-api.ts";
import { assertCanShowCard } from "../team-tool-policy.ts";
import { pendingApprovalsFor } from "../pending-approvals.ts";
import { createPublicFetch } from "../public-fetch.ts";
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

    return {
        guard: app.guard,
        approvals: toolApprovalsFor(app),
        pendingApprovals: pendingApprovalsFor(app),
        agentDir: getAgentDir(),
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
        canSteer: (id, personId) => app.steeringUser(id, personId) !== undefined,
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
        sessionCleanup: app.sessionCleanup,
        background: app.background,
        jobSupervision: (id, after) => readJobSupervision(app, id, undefined, after),
        goals: app.goals,
        browsers: app.browsers,
        memory: app.memory,
        customizations: app.customizations,
        transcriptRecall: app.transcriptRecall,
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
        gallery: app.gallery,
        updates: app.updates,
        text: Object.freeze({ quoted, defang }),
        thinkingLevels: THINKING_LEVELS,
        toolNames: () =>
            registry
                .snapshot()
                .tools()
                .map(({ tool }) => tool.name),
    };
}
