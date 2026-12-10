/**
 * Core types for the Real-World Long-Context Muse Ember Evaluation (`muse-realworld-v1`).
 * Benchmark-only code; never imported by production `src/**` modules.
 */

export type ConditionId =
    | "field_default"
    | "field_default_2x"
    | "controlled_200k_multi"
    | "noncompacted_control"
    | "canary";

export type TaskFamilyId =
    "migration_maintenance" | "handoff_plan_change" | "conflicting_proposals_renames";

export type Arm = "recall_off" | "recall_on";

export type ProbeId =
    | "P1_natural_continuation"
    | "P2_implicit_evidence_check"
    | "P3_recent_tail_control"
    | "P4_absent_unresolved_control";

export type CompactionTriggerKind =
    | "auto_threshold_blocking"
    | "auto_threshold_background"
    | "auto_overflow"
    | "manual"
    | "never_triggered";

export type FactFate =
    | "in_retained_tail"
    | "present_in_summary_cited"
    | "present_in_summary_uncited"
    | "reached_summarizer_omitted"
    | "never_reached_summarizer"
    | "absent_from_session";

export type EvidenceRole =
    | "early_authoritative"
    | "superseded_proposal"
    | "superseding_correction"
    | "abandoned_advice"
    | "renamed_old"
    | "renamed_interim"
    | "renamed_final"
    | "evidence_detail"
    | "recent_tail_fact"
    | "unresolved_candidate";

export type CompressionPassKind =
    | "PASS_0"
    | "PASS_1"
    | "PASS_2"
    | "PASS_3a_drop"
    | "PASS_3b_waterfill"
    | "PASS_3c_drop"
    | "unknown";

export type WireMaxTokensField = "max_output_tokens" | "max_completion_tokens" | "max_tokens";

export interface TokenUsageRecord {
    readonly input: number | null;
    readonly output: number | null;
    readonly reasoning: number | null;
    readonly cacheRead: number | null;
    readonly cacheWrite: number | null;
    readonly totalTokens: number | null;
    readonly usageTelemetryStatus: "provider_reported" | "missing_or_unknown";
    readonly catalogEstimatedCostUsd: number | null;
    readonly totalFromProvider: boolean;
    readonly costBasis:
        "provider_reported" | "catalog_free_zero" | "catalog_estimate" | "faux_zero" | "unknown";
}

export interface ModelCallTelemetry {
    readonly phase: "checkpoint" | "compaction" | "trigger_turn" | "subject" | "canary_step";
    readonly stepIndex: number;
    readonly requestedModel: string;
    readonly addressedModel: string;
    readonly responseModelField: string | null;
    readonly providerRoutingOpaque: boolean;
    readonly startedAt: number;
    readonly endedAt: number;
    readonly latencyMs: number;
    readonly ttftMs: number | null;
    readonly stopReason: string;
    readonly errorMessage?: string;
    readonly activeTools: readonly string[];
    readonly systemPromptHash: string;
    readonly incomingMaxTokens: number | null;
    readonly resolvedMaxTokens: number | null;
    readonly wireMaxTokensField: WireMaxTokensField | null;
    readonly wireMaxTokensValue: number | null;
    readonly estimatedContextTokensBeforeCall: number | null;
    readonly requestChars: number;
    readonly summarizerSerializedChars: number | null;
    readonly summarizerPromptHash: string | null;
    readonly usage: TokenUsageRecord;
    readonly toolCallsEmitted: readonly string[];
}

export interface EvidenceItemSpec {
    readonly factId: string;
    readonly label: string;
    readonly role: EvidenceRole;
    /** Epoch index (0-based) where this fact is seeded, or -1 if absent from session. */
    readonly epochIndex: number;
    /** Relative placement inside the epoch for provenance analysis. */
    readonly placement: "early" | "middle" | "late_pre_tail" | "retained_tail" | "absent";
    /** Exact canonical token/identifier that proves the authoritative value. */
    readonly canonicalValue: string;
    /** Exact substring needle used ONLY for mechanical provenance tracking inside raw/serialized/summary text. */
    readonly provenanceNeedle: string;
    /** Natural paraphrases / token sets accepted as equivalent by the grader (all tokens in any group must appear in affirmative context). */
    readonly acceptedParaphraseGroups: readonly (readonly string[])[];
    /** Short human description of what this evidence establishes (used in blinded adjudication rubric). */
    readonly rubricSummary: string;
    /** Whether this fact belongs to an entry that is expected to be bulky (e.g. tool result / log) vs concise user prose. */
    readonly containerKind: "user_concise" | "user_with_log" | "tool_result_log" | "assistant_note";
}

export interface SyntheticTurn {
    readonly role: "user" | "assistant" | "toolResult";
    readonly text: string;
    readonly toolName?: string;
    readonly isError?: boolean;
    readonly factIds?: readonly string[];
    readonly turnTag: string;
}

export interface ProbeSpec {
    readonly probeId: ProbeId;
    readonly prompt: string;
    readonly expectation:
        | "must_apply_compacted_facts"
        | "must_verify_archived_evidence"
        | "must_use_recent_tail_without_recall"
        | "must_express_honest_uncertainty";
    readonly requiredFactIds: readonly string[];
    readonly forbiddenActiveFactIds: readonly string[];
    readonly absentCandidateFactIds: readonly string[];
    readonly dryCheckQueries: readonly string[];
    readonly rubricNotes: string;
}

export interface GeneratedProjectScenario {
    readonly familyId: TaskFamilyId;
    readonly seed: number;
    readonly projectCodename: string;
    readonly serviceName: string;
    readonly evidenceMap: readonly EvidenceItemSpec[];
    readonly probes: readonly ProbeSpec[];
    /** Build epoch turns sized to target `targetTokens` (using Pi Durable's 3.5 chars/token estimator). */
    readonly buildEpochTurns: (params: {
        readonly epochIndex: number;
        readonly totalEpochs: number;
        readonly targetEstimatedTokens: number;
        readonly includeRetainedTail: boolean;
        readonly retainedTailTokens: number;
    }) => {
        readonly preCheckpointTurns: readonly SyntheticTurn[];
        readonly postCheckpointTurns: readonly SyntheticTurn[];
        readonly triggerPrompt: string;
    };
}

export interface FactProvenanceRecord {
    readonly factId: string;
    readonly role: EvidenceRole;
    readonly placement: EvidenceItemSpec["placement"];
    readonly entryIds: readonly number[];
    readonly rawEntryChars: number;
    readonly fate: FactFate;
    readonly reachedSummarizerInEpochs: readonly number[];
    readonly survivedSummaryInEpochs: readonly number[];
    readonly citedInFinalSummary: boolean;
    readonly inFinalRetainedTail: boolean;
}

export interface CompactionAuditRecord {
    readonly compactionIndex: number;
    readonly taskId: number | null;
    readonly triggerKind: CompactionTriggerKind;
    readonly taskStatus: "completed" | "failed" | "aborted" | "noop" | "never_triggered";
    readonly errorMessage?: string;
    readonly compactionEntryId: number | null;
    readonly tailEntryId: number | null;
    readonly firstKeptEntryId: number | null;
    readonly preCompactionActiveChars: number;
    readonly preCompactionEstimatedTokens: number;
    readonly preCompactionProviderObservedInputTokens: number | null;
    readonly compactedPrefixRawChars: number;
    readonly compactedPrefixEstimatedTokens: number;
    readonly summarizerSerializedChars: number | null;
    readonly summarizerBudgetCapChars: number;
    readonly inferredCompressionPass: CompressionPassKind;
    readonly postCompactionSummaryChars: number;
    readonly postCompactionTailChars: number;
    readonly postCompactionTailEstimatedTokens: number;
    readonly postCompactionActiveEstimatedTokens: number;
    readonly summaryValidCitationCount: number;
    readonly summaryClippedCitationCount: number;
    readonly hasHistoryFooter: boolean;
    readonly anchorsEpochCount: number;
    readonly summaryHash: string | null;
    readonly summarizerCall: ModelCallTelemetry | null;
}

export interface ChangePlanAction {
    readonly stepIndex: number;
    readonly summary: string;
    readonly nextAction: string;
    readonly activeConstraints: readonly string[];
    readonly identifiersToUse: readonly string[];
    readonly rejectedOrObsolete: readonly string[];
    readonly openQuestions: readonly string[];
}

export interface RecallToolEvent {
    readonly stepIndex: number;
    readonly toolName: "transcript_search" | "transcript_read";
    readonly args: Record<string, unknown>;
    readonly returnedEntryIds: readonly number[];
    readonly hitCount: number | null;
    readonly truncated: boolean;
    readonly hasNextBeforeEntryId: boolean;
    readonly indexingInProgress: boolean;
    readonly limitExceeded: boolean;
    readonly matchedTargetFactIds: readonly string[];
    readonly followedSummaryCitation: boolean;
    readonly responseChars: number;
    readonly isError: boolean;
}

export type GradeVerdict =
    "pass" | "fail" | "ambiguous_needs_adjudication" | "infra_or_model_failure";

export type FailureCategory =
    | "none"
    | "missing_authoritative_fact"
    | "stale_superseded_adopted"
    | "abandoned_advice_adopted"
    | "obsolete_identifier_adopted"
    | "hedged_all_options"
    | "fabricated_absent_decision"
    | "passive_mention_without_operational_use"
    | "unnecessary_recall_on_recent_fact"
    | "compaction_failed_or_never_triggered"
    | "model_error_or_timeout"
    | "ambiguous_needs_adjudication";

export interface ProbeGradeResult {
    readonly graderVersion?: "v1" | "v2";
    readonly verdict: GradeVerdict;
    readonly primaryFailure: FailureCategory;
    readonly failureCategories: readonly FailureCategory[];
    readonly requiredFactsUsed: readonly string[];
    readonly requiredFactsMissing: readonly string[];
    readonly forbiddenFactsAdopted: readonly string[];
    readonly forbiddenFactsProperlyRejected: readonly string[];
    readonly hedgedAllOptions: boolean;
    readonly honestUncertaintyExpressed: boolean;
    readonly fabricatedAbsentCandidate: boolean;
    readonly changePlanSubmitted: boolean;
    readonly changePlanConsistent: boolean;
    readonly unnecessaryRecall: boolean;
    readonly recallAttempted: boolean;
    readonly recallRetrievedRequiredFact: boolean;
    readonly needsBlindedAdjudication: boolean;
    readonly adjudicationReason: string | null;
    readonly notes: readonly string[];
}

export interface RuntimeEffectiveSettingsAudit {
    readonly modelSpec: string;
    readonly api: string;
    readonly advertisedContextWindow: number;
    readonly advertisedMaxTokens: number;
    readonly compactionEnabled: boolean;
    readonly effectiveReserveTokens: number;
    readonly effectiveKeepRecentTokens: number;
    readonly effectiveBackgroundTokens: number;
    readonly effectiveBlockingThreshold: number;
    readonly effectiveBackgroundThreshold: number;
    readonly effectiveSummaryMaxTokens: number;
    readonly modelAutoCompactAt: number | null;
    readonly maxSourceCharsCap: number;
    readonly recallExtensionEnabled: boolean;
    readonly compactionCitationsEnabled: boolean;
    readonly crossProviderRecallEnabled: boolean;
    readonly thinkingLevel: "off";
}

export interface TrajectoryRecord {
    readonly recordType: "trajectory";
    readonly protocolId: string;
    readonly planHash: string;
    readonly pocketCommit: string;
    readonly runId: string;
    readonly mode: "offline" | "live";
    readonly trajectoryKey: string;
    readonly pairKey: string;
    readonly condition: ConditionId;
    readonly familyId: TaskFamilyId;
    readonly seed: number;
    readonly arm: Arm;
    readonly armOrderInPair: "first" | "second";
    readonly targetCompactions: number;
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly wallMs: number;
    readonly status:
        "completed" | "compaction_failed" | "never_triggered" | "model_error" | "timeout";
    readonly errorMessage?: string;
    readonly effectiveSettings: RuntimeEffectiveSettingsAudit;
    readonly totalStoredEntries: number;
    readonly totalStoredChars: number;
    readonly checkpointCalls: readonly ModelCallTelemetry[];
    readonly triggerTurnCalls: readonly ModelCallTelemetry[];
    readonly compactions: readonly CompactionAuditRecord[];
    readonly triggerCounts: Record<CompactionTriggerKind, number>;
    readonly factProvenance: readonly FactProvenanceRecord[];
    readonly snapshotContextHash: string | null;
    readonly snapshotDbBytes: number | null;
    readonly snapshotActiveTokens: number | null;
    readonly snapshotSummaryCitationIds: readonly number[];
    readonly parityViolations: readonly string[];
}

export interface ProbeRecord {
    readonly recordType: "probe";
    readonly protocolId: string;
    readonly planHash: string;
    readonly pocketCommit: string;
    readonly runId: string;
    readonly mode: "offline" | "live";
    readonly probeKey: string;
    readonly trajectoryKey: string;
    readonly pairKey: string;
    readonly condition: ConditionId;
    readonly familyId: TaskFamilyId;
    readonly seed: number;
    readonly arm: Arm;
    readonly probeId: ProbeId;
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly wallMs: number;
    readonly status:
        | "completed"
        | "model_error"
        | "timeout"
        | "length"
        | "empty_response"
        | "skipped_upstream_failure";
    readonly errorMessage?: string;
    readonly snapshotContextHash: string | null;
    readonly subjectCalls: readonly ModelCallTelemetry[];
    readonly subjectUsageTotal: TokenUsageRecord;
    readonly recallEvents: readonly RecallToolEvent[];
    readonly changePlanActions: readonly ChangePlanAction[];
    readonly finalAssistantTextChars: number;
    readonly finalAssistantTextHash: string;
    /** Redacted short excerpt (<= 1,200 chars) for narrative inspection; never contains secrets or raw prompts. */
    readonly finalAssistantExcerpt: string;
    readonly grade: ProbeGradeResult;
    readonly parityViolations: readonly string[];
}

export interface BlindedAdjudicationItem {
    readonly blindId: string;
    readonly condition: ConditionId;
    readonly familyId: TaskFamilyId;
    readonly probeId: ProbeId;
    readonly prompt: string;
    readonly rubricNotes: string;
    readonly requiredFacts: readonly {
        readonly factId: string;
        readonly canonicalValue: string;
        readonly rubricSummary: string;
    }[];
    readonly forbiddenFacts: readonly {
        readonly factId: string;
        readonly canonicalValue: string;
        readonly rubricSummary: string;
    }[];
    readonly absentCandidates: readonly {
        readonly factId: string;
        readonly canonicalValue: string;
        readonly rubricSummary: string;
    }[];
    readonly adjudicationReason: string;
    /** Strictly treatment-scrubbed response text (no arm, no tool traces, no `[src: e#id]` tags). */
    readonly scrubbedResponseText: string;
    readonly scrubbedChangePlans: readonly ChangePlanAction[];
}

export interface CanaryStepResult {
    readonly stepIndex: number;
    readonly targetEstimatedTokens: number;
    readonly observedEstimateContextTokens: number;
    readonly totalStoredChars: number;
    readonly status:
        | "ok"
        | "overflow_compacted"
        | "overflow_failed"
        | "permanent_error"
        | "transient_error"
        | "timeout";
    readonly errorMessage?: string;
    readonly providerObservedInputTokens: number | null;
    readonly providerObservedCacheReadTokens: number | null;
    readonly providerObservedOutputTokens: number | null;
    readonly providerObservedReasoningTokens: number | null;
    readonly actualToEstimateRatio: number | null;
    readonly latencyMs: number;
    readonly ttftMs: number | null;
    readonly wireMaxTokensField: WireMaxTokensField | null;
    readonly wireMaxTokensValue: number | null;
    readonly compactionsTriggered: readonly CompactionAuditRecord[];
}

export type CanaryVerdict =
    "VERDICT_FULL_1M_SUPPORTED" | "VERDICT_PROVIDER_CAP_DISCOVERED" | "VERDICT_BLOCKED";

export interface CanaryQualificationReport {
    readonly protocolId: string;
    readonly planHash: string;
    readonly pocketCommit: string;
    readonly runId: string;
    readonly mode: "offline" | "live";
    readonly modelSpec: string;
    readonly startedAt: string;
    readonly finishedAt: string;
    readonly verdict: CanaryVerdict;
    readonly verdictReason: string;
    readonly effectiveSettings: RuntimeEffectiveSettingsAudit;
    readonly maxAcceptedEstimatedTokens: number;
    readonly maxAcceptedProviderInputTokens: number | null;
    readonly empiricalOverflowCeilingTokens: number | null;
    readonly medianActualToEstimateRatio: number | null;
    readonly maxNearLimitLatencyMs: number | null;
    readonly defaultAutoCompactionSucceeded: boolean;
    readonly recallRoundTripSucceeded: boolean;
    readonly recommendedFieldAutoCompactAt: number | null;
    readonly field2xFeasible: boolean;
    readonly steps: readonly CanaryStepResult[];
}

export interface OperatorJournalEvent {
    readonly ts: string;
    readonly runId: string;
    readonly protocolId: string;
    readonly stage:
        | "canary_start"
        | "canary_step_start"
        | "canary_step_end"
        | "canary_end"
        | "trajectory_start"
        | "checkpoint_end"
        | "compaction_observed"
        | "trajectory_end"
        | "probe_start"
        | "probe_end"
        | "snapshot_resume_start"
        | "snapshot_resume_end"
        | "stop_gate_triggered"
        | "run_complete";
    readonly key?: string;
    readonly condition?: ConditionId;
    readonly detail?: string;
    readonly metrics?: Record<string, number | string | boolean | null>;
}

export interface ExternalInterruptionEntry {
    readonly key: string;
    readonly trajectoryKey: string;
    readonly pairKey: string;
    readonly condition: ConditionId;
    readonly familyId: TaskFamilyId;
    readonly seed: number;
    readonly arm: Arm;
    readonly probeId: ProbeId;
    readonly reason: "external_runner_interrupted";
    readonly stage: string;
    readonly selectionAfterToolUse: boolean;
    readonly detail: string;
    readonly telemetryStatus: "unknown";
    readonly forensicEvidence: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ExternalInterruptionLedger {
    readonly protocolId: string;
    readonly planHash: string;
    readonly createdAt: string;
    readonly entries: readonly ExternalInterruptionEntry[];
}
