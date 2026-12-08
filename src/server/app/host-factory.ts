/**
 * The `PocketHost` that `PocketApp` gives every extension module: its parts, and functions over the app. `PocketApp.#open`
 * builds it once, after the registry and before the extension loader.
 */
import type { Context } from "@earendil-works/chord/context";
import { getAgentDir, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { ConversationId, Registry } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { classifyThrough } from "../classify.ts";
import { ask, browserFor } from "../extension-points.ts";
import { defang, quoted } from "../fence.ts";
import type { ApprovalRequest, ModelRequestShaper, PeerGuardContext, PocketHost } from "../host.ts";
import type { InboxDelivery, VerifiedRelayAuthority } from "../inbox.ts";
import { readJobSupervision } from "../job-supervision.ts";
import { modelInfo, resolveModel, THINKING_LEVELS } from "../models.ts";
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
import { pocketVersion } from "../versions.ts";

/** What the host needs of the app's private state, which `PocketApp` passes in. */
export type HostAccess = {
    registerModelProvider: (provider: string, config: ProviderConfig) => () => void;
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
    return {
        guard: app.guard,
        approvals: app.approvals,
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
        registerModelProvider: (provider, config) =>
            internal.registerModelProvider(provider, config),
        registerWorkspaceProvider: (scheme, provider) =>
            app.registerWorkspaceProvider(scheme, provider),
        registerPeerSandboxProvisioner: (provisioner) =>
            app.registerPeerSandboxProvisioner(provisioner),
        describeWorkspace: (cwd) => app.describeWorkspace(cwd),
        closing: () => app.closing,
        shapeModelRequests: (shape) => {
            internal.shapers.push(shape);

            return () => {
                const index = internal.shapers.indexOf(shape);

                if (index >= 0) {
                    internal.shapers.splice(index, 1);
                }
            };
        },
        fetchPublic: createPublicFetch(),
        requesterOf: (conversationId) => app.attribution.requesterOf(conversationId),
        roleOf: (personId) => app.config.userById(personId)?.role,
        canSteer: (id, personId) => app.steeringUser(id, personId) !== undefined,
        resolveSshToolAuthority: (conversationId, context) =>
            app.resolveSshToolAuthority(conversationId, context),
        onOwnerAuthChanged: (listener) => app.config.onOwnerChange(listener),
        isOwnerOnlyGuardConversation: (id) => app.isSshConversation(id),
        workspacePolicyChanged: (boundary) => app.workspacePolicyChanged(boundary),
        peerGuard: Object.freeze({
            capture: (conversationId: ConversationId) => app.capturePeerGuard(conversationId),
            isAuthorized: (conversationId: ConversationId, pinned: PeerGuardContext | undefined) =>
                app.isPeerGuardAuthorized(conversationId, pinned),
            request: (asked: ApprovalRequest, pinned: PeerGuardContext, context: Context) =>
                app.approvals.requestPeerGuard(asked, pinned, context),
        }),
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
        activity: (conversationId, text, by) => app.collab.moduleActivity(conversationId, text, by),
        stopToolCall: (conversationId, callId) => app.stopToolCall(conversationId, callId),
        waitsForLimit: (conversationId) =>
            app.limits.waits().some((wait) => wait.conversationId === Number(conversationId)),
        classifyRunOutcome: (id, answerId, answer) => app.classifyRunOutcome(id, answerId, answer),
        redactHidden: (text, id) => app.hidden.replace(text, id),
        redactHiddenSafe: (text, id) => app.hidden.safe(text, id),
        alertOwner: (conversationId, title, body) =>
            app.alerts.ownerAlert(conversationId, title, body),
        heldBack: (conversationId) => app.spend.heldBack(conversationId),
        isPeerOriginConversation: (conversationId) => app.isPeerOriginConversation(conversationId),
        assertPeerOriginModelAllowed: (conversationId, modelSpec) =>
            app.assertPeerOriginModelChangeAllowed(conversationId, modelSpec),
        inbox: Object.freeze({
            deliver: (target: ConversationId, delivery: InboxDelivery) =>
                app.inbox.deliver(target, delivery),
            deliverCurrent: (
                target: ConversationId,
                delivery: InboxDelivery,
                checkCurrent: () => void,
                authority?: VerifiedRelayAuthority,
            ) => app.inbox.deliver(target, delivery, checkCurrent, authority),
        }),
        onLimitsChanged: (listener) => app.spend.onLimitsChanged(listener),
        linkedSessions: app.linkedSessions,
        sessions: app.extensionSessions,
        compaction: app.extensionCompaction,
        cwdOf: (conversationId) => app.cwdOf(conversationId),
        schedules: app.schedules,
        sessionCleanup: app.sessionCleanup,
        background: app.background,
        jobSupervision: (id, after) => readJobSupervision(app, id, undefined, after),
        goals: app.goals,
        browsers: app.browsers,
        pip: app.pip,
        pipCompaction: app.pipCompaction,
        watches: app.watches,
        repoWatches: app.repoWatches,
        memory: app.memory,
        delegation: app.delegation,
        surfaces: Object.freeze({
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
