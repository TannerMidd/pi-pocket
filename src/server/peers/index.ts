/**
 * Offline peer-to-peer wire, identity, endpoint, descriptor, and pairing primitives (M3 slice 1).
 *
 * Narrow public exports only: no HTTP routes, network listeners, global state, or startup key
 * generation live here.
 */
export {
    computePeerApprovalPayloadHash,
    evaluateExactSafeApprovalDisplay,
    PeerApprovalsBridge,
    type PeerApprovalDecideRequest,
    type PeerApprovalItem,
} from "./approvals.ts";
export {
    evaluateAgentPeerSourceAuthority,
    evaluateIncomingPeerAuthority,
    inspectAncestryPeerOrigin,
} from "./agent-authority.ts";
export {
    isPeerReadHandle,
    isPeerWorkerAddress,
    looksLikePeerAddress,
    PeerAgentReadService,
} from "./agent-read.ts";
export { PeerAgentSessionsService, type PeerAgentSessionsLimits } from "./agent-sessions.ts";
export { PeerRunOutcomesJournal, type PeerRunOutcomesOptions } from "./run-outcomes.ts";
export {
    createPeerWorkerFollowTask,
    formatPeerWorkerReport,
    MAX_PEER_REPORT_CHARS,
    type PeerReportDeliveryHookInfo,
    type PeerWorkerFollowOptions,
    type PeerWorkerFollowTask,
} from "./worker-follow.ts";
export {
    derivePeerOperationKey,
    formatPeerOperationKey,
    hashPeerMutationIntent,
    parsePeerOperationKey,
    validatePeerMutationRequest,
    validatePositiveSessionId,
    type PeerArchiveRequest,
    type PeerMessageRequest,
    type PeerStartRequest,
    type PeerStopRequest,
} from "./admission-codec.ts";
export {
    PeerMutationAdmission,
    type PeerAdmissionTxContext,
    type PeerMutationAdmissionOptions,
    type PeerMutationCaller,
} from "./admission.ts";
export {
    defangPeerMessageText,
    formatPeerHumanMessage,
    peerDisplayName,
    PeerMutationDelivery,
    type PeerMutationDeliveryOptions,
} from "./mutations.ts";
export {
    createPeerQueueTask,
    createPeerSteerTask,
    type PeerQueueLimits,
    type PeerQueueTask,
    type PeerSteerTask,
    promoteSurvivingInbox,
    pruneInvalidPeerQueues,
    resolvePeerQueueLimits,
    verifyExclusivePeerRunInTx,
} from "./queue.ts";
export { PeerAuditLog, peerAuditPath, type PeerAuditOp, type PeerAuditRecord } from "./audit.ts";
export {
    assertFenceCapability,
    assertNarrowedCeiling,
    assertPinnedDescriptor,
    buildPeerDescriptor,
    ceilingFromPreset,
    DEFAULT_LOCAL_PEER_CAPABILITIES,
    hasFenceCapability,
    negotiatePeerCapabilities,
    parseUntrustedDescriptor,
    PEER_CAPABILITY_AGENT_DELEGATION_V1,
    PEER_CAPABILITY_AGENT_ORCHESTRATE_V1,
    PEER_CAPABILITY_AGENT_READ_V1,
    PEER_CAPABILITY_AGENT_SESSIONS_V1,
    PEER_CAPABILITY_APPROVE_V1,
    PEER_CAPABILITY_EVENTS_V1,
    PEER_CAPABILITY_FENCE_V1,
    PEER_CAPABILITY_OPTIONAL_LIMITS_V1,
    PEER_CAPABILITY_PAIR_V1,
    PEER_CAPABILITY_READ_V1,
    PEER_CAPABILITY_SESSIONS_V1,
    PEER_CAPABILITY_SPEND_V1,
    PEER_CAPABILITY_TRANSFER_V1,
    PEER_CAPABILITY_WORKTREE_V1,
    PEER_UNFINISHED_CAPABILITIES,
    pinPeerDescriptor,
    validatePeerCeiling,
    type PeerScope,
    type PeerCeiling,
    type PeerPreset,
    type PinnedPeerDescriptor,
    type PresetCeilingOverrides,
    type UntrustedPeerDescriptor,
} from "./descriptor.ts";
export {
    assertNoForbiddenPeerHeaders,
    assertNoTransportDowngrade,
    detectTlsTerminatingTunnel,
    normalizePeerEndpoint,
    normalizePeerRoute,
    parsePeerRequestTarget,
    type PeerEndpointTransport,
    type PeerHttpMethod,
} from "./endpoint.ts";
export {
    createPeerIdentity,
    createPeerTlsServer,
    ensurePeerIdentity,
    fingerprintsEqual,
    formatFingerprintDisplay,
    generateEphemeralPeerIdentity,
    loadPeerIdentity,
    parseEd25519PublicKey,
    parseFingerprint,
    peerIdFromPublicKey,
    peerIdentityPath,
    peerIdsEqual,
    verifyEd25519Signature,
    type PeerFingerprint,
    type PeerId,
    type PeerIdentity,
    type PeerPublicIdentity,
} from "./identity.ts";
export {
    buildPeerSelfSignedCertPem,
    ED25519_SPKI_PREFIX,
    verifyPeerPinnedX509Certificate,
} from "./peer-tls-cert.ts";
export {
    PeerDirectListenerManager,
    selectLocalTailscaleBindAddress,
    type ActiveDirectListenerEndpoint,
    type PeerDirectListenerOptions,
} from "./direct-listener.ts";
export {
    assertAllowedKeys,
    DEFAULT_PEER_ENTRIES_PAGE,
    DEFAULT_PEER_EVENTS_PAGE,
    IDLE_LINK_EXPIRY_MS,
    isLowerHex64,
    isPlainRecord,
    MAX_DESCRIPTOR_BYTES,
    MAX_PAIR_REQUEST_BYTES,
    MAX_PEER_APPROVAL_ANSWER_BYTES,
    MAX_PEER_REPORT_ACK_BYTES,
    MAX_PEER_REPORT_BODY_BYTES,
    MAX_PEER_CONTROL_BODY_BYTES,
    MAX_PEER_CURSOR_LENGTH,
    MAX_PEER_ENTRIES_PAGE,
    MAX_PEER_EVENT_POLL_WAIT_MS,
    MAX_PEER_EVENTS_PAGE,
    MAX_PEER_MESSAGE_BODY_BYTES,
    MAX_PEER_MUTATION_MESSAGE_BYTES,
    MAX_PEER_START_BODY_BYTES,
    MAX_PEER_TRANSFER_BODY_BYTES,
    MAX_RESPONSE_BYTES,
    MAX_URL_LENGTH,
    ONE_HOUR_MS,
    PAIRING_MAX_FAILURES,
    PAIRING_MAX_REJECTED_CONFIRMATIONS,
    PAIRING_MAX_TTL_MS,
    PAIRING_STRING_PREFIX,
    parseBoundedJson,
    PEER_AUDIT_FILE,
    PEER_DIRECT_LISTENER_FILE,
    PEER_LINKS_FILE,
    PEER_PROTOCOL_VERSION,
    PEER_STORAGE_DIR,
    PeerProtocolError,
    SIGNATURE_WINDOW_MS,
    validatePeerDisplayName,
    validatePeerModelId,
    type PeerProtocolErrorCode,
} from "./limits.ts";
export {
    assertPeerIncomingOperationAccess,
    assertPeerModelAllowed,
    assertPeerOriginNoWorkspace,
    assertPeerScope,
    assertPeerSessionAccess,
    createPeerOrigin,
    createPeerPrincipal,
    evaluatePeerIncomingOperationAccess,
    evaluatePeerSessionAccess,
    isPeerPrincipalId,
    PEER_PRINCIPAL_PREFIX,
    peerPrincipalId,
    pruneFolderBindingsToCeiling,
    pruneWorktreeRepoRootsToCeiling,
    resolvePeerAllowedFolders,
    resolvePeerAllowedModels,
    snapshotDefaultPeerModels,
    validatePeerFolderBindings,
    validatePeerOrigin,
    type PeerPrincipal,
    type PeerSessionSubject,
} from "./fence.ts";
export { isPeerOwnedSandboxCwd, PEER_CAPABILITY_SANDBOX_ONLY_V1 } from "./sandbox-policy.ts";
export {
    GENERIC_PEER_MODEL_ERROR,
    GENERIC_PEER_RUN_FAILURE,
    PeerEventFeed,
    projectPeerFolders,
    projectPeerModels,
    projectPeerSessionEntries,
    projectPeerSessionsList,
    projectRawEntryToPeer,
    sanitizePeerOneLine,
    sanitizePeerPlainText,
    type PeerEntriesResponse,
    type PeerEventsResponse,
    type PeerFoldersResponse,
    type PeerModelsResponse,
    type PeerSessionsListResponse,
    type PeerSessionSummary,
} from "./projection.ts";
export {
    arePeerLimitsTightened,
    PeerLinkStore,
    peerLinksPath,
    reviewOutgoingEndpointChange,
    type OutgoingEndpointReview,
    type StoredIncomingLink,
    type StoredOutgoingLink,
} from "./links.ts";
export {
    PeerClient,
    type OutboundPairResult,
    type OutboundProbeResult,
    type OutboundUnlinkResult,
    type PeerLinkStatusSnapshot,
    type PeerRelayLimits,
    type RelayedAllPeerSessionsResponse,
    type RelayedPeerArchiveResponse,
    type RelayedPeerEntriesResponse,
    type RelayedPeerEventsResponse,
    type RelayedPeerFoldersResponse,
    type RelayedPeerMessageResponse,
    type RelayedPeerModelsResponse,
    type RelayedPeerSessionsResponse,
    type RelayedPeerStartResponse,
    type RelayedPeerStopResponse,
} from "./client.ts";
export {
    buildPeerOpenOnMachine,
    parseVerifiedApprovalsReply,
    parseVerifiedSpendReply,
} from "./relay-codec.ts";
export {
    createNodePeerTransport,
    isLoopbackIp,
    type PeerTransport,
    type PeerTransportRequest,
    type PeerTransportResponse,
} from "./transport.ts";
export { DurableReplayStore, peerReplayPath } from "./replay-store.ts";
export {
    PeerService,
    type OutgoingLinkView,
    type PeerLifecycleEvent,
    type PeerServiceTimer,
} from "./service.ts";
export {
    deriveDefaultPeerFolder,
    resolveDefaultPeerEndpoint,
    resolveDefaultPeerModelPolicy,
    type DefaultPeerEndpoint,
    type DefaultPeerFolderResult,
    type DefaultPeerModelPolicy,
} from "./pairing-defaults.ts";
export {
    discoverExternalTailscaleServe,
    EXTERNAL_SERVE_FORCE_REFRESH_MIN_INTERVAL_MS,
    EXTERNAL_SERVE_MAX_PENDING_PROBES,
    EXTERNAL_SERVE_MAX_PROBE_PROOF_TTL_MS,
    EXTERNAL_SERVE_MAX_PROBES,
    EXTERNAL_SERVE_POSITIVE_CACHE_TTL_MS,
    ExternalServeDiscoveryCache,
    isTailscaleOverlayIpv4,
    isTailscaleOverlayIpv6,
    listLocalTailscaleOverlayAddresses,
    normalizeTailscaleMagicDnsHostname,
    PEER_SELF_PROBE_NONCE_HEADER,
    PEER_SELF_PROBE_PROOF_HEADER,
    SelfProbeCoordinator,
    type BeginSelfProbeAttempt,
    type ExternalServeDiscoveryOptions,
    type SelfProbeAttemptHandle,
} from "./external-serve-discovery.ts";
export {
    createPairRequest,
    PairingAuthority,
    parsePairingString,
    type PairResponsePayload,
} from "./pairing.ts";
export {
    hashPeerTransferIntentFromDigest,
    hashPeerTransferPayload,
    MAX_PEER_TRANSFER_RECONCILE_BODY_BYTES,
} from "./transfer-contract.ts";
export { PeerTransferDestination } from "./transfer-dest.ts";
export {
    archiveTransferredSourceSession,
    PeerTransferSourceError,
    preparePeerTransferSource,
} from "./transfer-source.ts";
export {
    generatePeerNonce,
    PEER_REQUEST_HEADER,
    PEER_RESPONSE_HEADER,
    ReplayCache,
    signPeerRequest,
    signPeerResponse,
    verifyPeerRequest,
    verifyPeerResponse,
    type PeerCallerRole,
    type PeerReplayStore,
} from "./wire.ts";
export {
    encodePeerReportAck,
    encodePeerReportPayload,
    parsePeerReportAck,
    parsePeerReportPayload,
    PEER_REPORTS_PATH,
} from "./reports-codec.ts";
export { PeerReportsInbox } from "./reports-inbox.ts";
export {
    createAppReportSourceAdapter,
    PeerReportSender,
    type PeerReportSenderOptions,
} from "./reports-sender.ts";
