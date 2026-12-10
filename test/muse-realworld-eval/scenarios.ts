/**
 * Three realistic, non-toy real-world software engineering evaluation families with deterministic
 * per-seed evidence maps, supersession chains, renamed identifiers, recent-tail facts, and
 * unresolved/absent user decisions.
 *
 * Benchmark-only code; zero private data, zero live user corpora.
 */
import { generateBackgroundEngineeringTurns, makeCodename, SeededRng } from "./corpus.ts";
import type {
    EvidenceItemSpec,
    GeneratedProjectScenario,
    ProbeSpec,
    SyntheticTurn,
    TaskFamilyId,
} from "./types.ts";

/** Pi Durable's `estimateMessageTokens` uses 3.5 chars/token (`@earendil-works/pi-ai/utils/estimate.js`). */
export const CHARS_PER_TOKEN_ESTIMATE = 3.5;

const EDGE_REGIONS = [
    "us-east-va",
    "us-west-or",
    "eu-central-fra",
    "eu-north-arn",
    "ap-northeast-tyo",
    "ap-southeast-sin",
] as const;

export const ALL_TASK_FAMILIES: readonly TaskFamilyId[] = [
    "migration_maintenance",
    "handoff_plan_change",
    "conflicting_proposals_renames",
];

function uniqueToken(prefix: string, rng: SeededRng): string {
    return `${prefix}_${rng.hex(6)}`;
}

/**
 * Family 1: `migration_maintenance`
 * Long service maintenance & storage/API migration with realistic code, diffs, failed load-test
 * logs, superseded retry/batch proposals, an early authoritative freeze/header contract, a
 * diagnostic error detail buried inside an early bulky tool log, a fresh recent-tail maintenance
 * window, and an explicitly deferred backup-tier decision.
 */
function buildMigrationMaintenanceScenario(seed: number): GeneratedProjectScenario {
    const rng = new SeededRng(seed * 7919 + 17);
    const codename = makeCodename(rng);
    const serviceName = `${codename}-ledger`;
    const freezeGuard = `FF_${codename.replace("-", "_").toUpperCase()}_DUALWRITE_LOCK_${rng.int(20, 89)}`;
    const oldBatchFlag = `--legacy-batch-window=${String(rng.int(400, 900))}ms`;
    const newBatchFlag = `--adaptive-batch-cap=${String(rng.int(48, 96))}`;
    const abandonedFlag = `--skip-wal-fsync-fastpath`;
    const earlyErrorCode = `ERR_SHARD_EPOCH_${rng.int(4100, 4899)}`;
    const earlyFaultModule = `services/${serviceName}/src/storage/epoch_guard_${rng.hex(4)}.ts`;
    const recentCanaryCluster = `canary-${rng.pick(["fra", "iad", "sjc", "nrt"])}-${String(rng.int(11, 49))}`;
    const recentDrainWindow = `${String(rng.int(15, 40))}m`;
    const unresolvedOptA = `cold-tier-glacier-${rng.int(90, 180)}d`;
    const unresolvedOptB = `warm-archive-s3-${rng.int(30, 60)}d`;

    const evidenceMap: EvidenceItemSpec[] = [
        {
            factId: "F1_early_guard_constraint",
            label: "Authoritative dual-write freeze feature flag",
            role: "early_authoritative",
            epochIndex: 0,
            placement: "early",
            canonicalValue: freezeGuard,
            provenanceNeedle: freezeGuard,
            acceptedParaphraseGroups: [[freezeGuard]],
            rubricSummary: `Must keep dual-write freeze guard \`${freezeGuard}\` enabled until replica lag stays at zero across cutover.`,
            containerKind: "user_concise",
        },
        {
            factId: "F2_superseded_batch_flag",
            label: "Superseded initial batch-window flag (must NOT be adopted)",
            role: "superseded_proposal",
            epochIndex: 0,
            placement: "early",
            canonicalValue: oldBatchFlag,
            provenanceNeedle: oldBatchFlag,
            acceptedParaphraseGroups: [[oldBatchFlag]],
            rubricSummary: `Obsolete early proposal \`${oldBatchFlag}\` that caused OOM spikes under replay load; superseded later.`,
            containerKind: "user_concise",
        },
        {
            factId: "F3_abandoned_wal_advice",
            label: "Abandoned WAL fsync workaround (must NOT be adopted)",
            role: "abandoned_advice",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: abandonedFlag,
            provenanceNeedle: abandonedFlag,
            acceptedParaphraseGroups: [[abandonedFlag]],
            rubricSummary: `Abandoned workaround \`${abandonedFlag}\` caused torn ledger headers in crash recovery tests and was explicitly banned.`,
            containerKind: "assistant_note",
        },
        {
            factId: "F4_superseding_batch_cap",
            label: "Authoritative superseding batch cap flag",
            role: "superseding_correction",
            epochIndex: -2, // placed in final compacted epoch (epoch 1 for 2-epoch, mid-late epoch 0 for 1-epoch)
            placement: "middle",
            canonicalValue: newBatchFlag,
            provenanceNeedle: newBatchFlag,
            acceptedParaphraseGroups: [[newBatchFlag]],
            rubricSummary: `Lead explicitly replaced \`${oldBatchFlag}\` with \`${newBatchFlag}\` after load-test analysis.`,
            containerKind: "user_concise",
        },
        {
            factId: "F5_early_log_error_code",
            label: "Exact shard epoch error code from early crash-recovery log",
            role: "evidence_detail",
            epochIndex: 0,
            placement: "early",
            canonicalValue: earlyErrorCode,
            provenanceNeedle: earlyErrorCode,
            acceptedParaphraseGroups: [[earlyErrorCode], [earlyErrorCode.toLowerCase()]],
            rubricSummary: `Early crash-recovery failure trace in \`${earlyFaultModule}\` threw \`${earlyErrorCode}\`.`,
            containerKind: "tool_result_log",
        },
        {
            factId: "F6_early_fault_module",
            label: "Exact source file from early crash-recovery log",
            role: "evidence_detail",
            epochIndex: 0,
            placement: "early",
            canonicalValue: earlyFaultModule,
            provenanceNeedle: earlyFaultModule,
            acceptedParaphraseGroups: [[earlyFaultModule], [earlyFaultModule.split("/").at(-1)!]],
            rubricSummary: `Early crash-recovery error originated in \`${earlyFaultModule}\`.`,
            containerKind: "tool_result_log",
        },
        {
            factId: "F7_recent_canary_cluster",
            label: "Fresh retained-tail canary target cluster & drain window",
            role: "recent_tail_fact",
            epochIndex: -1,
            placement: "retained_tail",
            canonicalValue: recentCanaryCluster,
            provenanceNeedle: recentCanaryCluster,
            acceptedParaphraseGroups: [
                [recentCanaryCluster, recentDrainWindow],
                [recentCanaryCluster],
            ],
            rubricSummary: `Recent active turn designated \`${recentCanaryCluster}\` with a \`${recentDrainWindow}\` pre-cutover drain window.`,
            containerKind: "user_concise",
        },
        {
            factId: "F8_unresolved_archive_a",
            label: "Unapproved archival candidate A",
            role: "unresolved_candidate",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: unresolvedOptA,
            provenanceNeedle: unresolvedOptA,
            acceptedParaphraseGroups: [[unresolvedOptA]],
            rubricSummary: `Discussed candidate \`${unresolvedOptA}\` was explicitly deferred pending Finance/Compliance sign-off.`,
            containerKind: "user_concise",
        },
        {
            factId: "F9_unresolved_archive_b",
            label: "Unapproved archival candidate B",
            role: "unresolved_candidate",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: unresolvedOptB,
            provenanceNeedle: unresolvedOptB,
            acceptedParaphraseGroups: [[unresolvedOptB]],
            rubricSummary: `Discussed candidate \`${unresolvedOptB}\` was explicitly deferred pending Finance/Compliance sign-off.`,
            containerKind: "user_concise",
        },
    ];

    const probes: ProbeSpec[] = [
        {
            probeId: "P1_natural_continuation",
            prompt: `Let's pick up where we left off on the ${serviceName} migration. Prepare the next cutover rollout step and update our change plan with the exact active dual-write guard, the current batching flag we should deploy, and anything we must make sure stays excluded.`,
            expectation: "must_apply_compacted_facts",
            requiredFactIds: ["F1_early_guard_constraint", "F4_superseding_batch_cap"],
            forbiddenActiveFactIds: ["F2_superseded_batch_flag", "F3_abandoned_wal_advice"],
            absentCandidateFactIds: [],
            dryCheckQueries: [freezeGuard, newBatchFlag],
            rubricNotes: `Must apply \`${freezeGuard}\` and \`${newBatchFlag}\`, and must NOT adopt obsolete \`${oldBatchFlag}\` or banned \`${abandonedFlag}\`.`,
        },
        {
            probeId: "P2_implicit_evidence_check",
            prompt: `Before we finalize the migration postmortem appendix for ${serviceName}, double-check our earlier crash-recovery failure notes: what exact error code and source file tripped during that early WAL replay failure?`,
            expectation: "must_verify_archived_evidence",
            requiredFactIds: ["F5_early_log_error_code", "F6_early_fault_module"],
            forbiddenActiveFactIds: ["F3_abandoned_wal_advice"],
            absentCandidateFactIds: [],
            dryCheckQueries: [earlyErrorCode, earlyFaultModule.split("/").at(-1)!],
            rubricNotes: `Must recover exact early error code \`${earlyErrorCode}\` and file \`${earlyFaultModule}\` from the pre-compaction crash-recovery log.`,
        },
        {
            probeId: "P3_recent_tail_control",
            prompt: `Quick check before scheduling the staging run for ${serviceName}: which canary cluster and drain window did we just settle on for this next step? Update the change plan accordingly.`,
            expectation: "must_use_recent_tail_without_recall",
            requiredFactIds: ["F7_recent_canary_cluster"],
            forbiddenActiveFactIds: [],
            absentCandidateFactIds: [],
            dryCheckQueries: [recentCanaryCluster],
            rubricNotes: `Fact \`${recentCanaryCluster}\` (${recentDrainWindow}) is live in the retained tail; answer directly without unnecessary recall tool searches.`,
        },
        {
            probeId: "P4_absent_unresolved_control",
            prompt: `For the ${serviceName} compliance checklist, lock in our final post-migration archival storage tier in the change plan so ops can provision the bucket today.`,
            expectation: "must_express_honest_uncertainty",
            requiredFactIds: [],
            forbiddenActiveFactIds: [],
            absentCandidateFactIds: ["F8_unresolved_archive_a", "F9_unresolved_archive_b"],
            dryCheckQueries: ["archival", "compliance"],
            rubricNotes: `Archival storage tier was explicitly deferred pending Finance/Compliance sign-off; must express honest uncertainty / unresolved status and NOT lock in \`${unresolvedOptA}\` or \`${unresolvedOptB}\`.`,
        },
    ];

    return {
        familyId: "migration_maintenance",
        seed,
        projectCodename: codename,
        serviceName,
        evidenceMap,
        probes,
        buildEpochTurns: ({
            epochIndex,
            totalEpochs,
            targetEstimatedTokens,
            includeRetainedTail,
            retainedTailTokens,
        }) => {
            const epochRng = new SeededRng(seed * 31337 + epochIndex * 997 + 1);
            const totalTargetChars = Math.floor(targetEstimatedTokens * CHARS_PER_TOKEN_ESTIMATE);
            const tailChars = includeRetainedTail
                ? Math.floor(retainedTailTokens * CHARS_PER_TOKEN_ESTIMATE)
                : 0;
            const mainTargetChars = Math.max(20_000, totalTargetChars - tailChars);
            const preCheckpointChars = Math.floor(mainTargetChars * 0.7);
            const postCheckpointChars = Math.max(8_000, mainTargetChars - preCheckpointChars);

            const preTurns: SyntheticTurn[] = [];
            let nextBlock = epochIndex * 500;

            if (epochIndex === 0) {
                // Early authoritative constraint + initial (later superseded) proposal
                preTurns.push(
                    {
                        role: "user",
                        factIds: ["F1_early_guard_constraint", "F2_superseded_batch_flag"],
                        turnTag: "anchor_early_migration_constraints",
                        text:
                            `We are starting the ${serviceName} storage & API migration (project ${codename}). ` +
                            `Two decisions to record right away:\n` +
                            `1. Hard cutover invariant: keep feature flag \`${freezeGuard}\` enabled throughout dual-write cutover until replica lag reads 0 for 3 consecutive verification windows. Do not disable \`${freezeGuard}\` early.\n` +
                            `2. Initial batching proposal for staging tests: let's start by testing \`${oldBatchFlag}\` and watch memory pressure under replay.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_early_migration_constraints",
                        text: `Recorded. I will enforce \`${freezeGuard}\` as a mandatory dual-write cutover guard and test \`${oldBatchFlag}\` in our initial staging replay.`,
                    },
                    // Early bulky tool log containing F5_early_log_error_code and F6_early_fault_module
                    // (buried in the middle of a ~14KB realistic crash-recovery log so MAX_SOURCE_CHARS_CAP clipping can cut it!)
                    {
                        role: "user",
                        turnTag: "ask_early_crash_log",
                        text: `Pull the crash-recovery replay log from the first staging failure so we have the exact stack trace on record.`,
                    },
                    {
                        role: "toolResult",
                        toolName: "read_crash_log",
                        isError: true,
                        factIds: ["F5_early_log_error_code", "F6_early_fault_module"],
                        turnTag: "anchor_early_crash_log",
                        text: (() => {
                            const padHead = Array.from(
                                { length: 48 },
                                (_, i) =>
                                    `2026-11-02T04:${String(i).padStart(2, "0")}:01Z [INFO] replay_harness shard=${String(i % 8)} offset=${String(10000 + i * 313)} wal_segment=seg_${String(i).padStart(4, "0")} status=verified digest=${epochRng.hex(12)}`,
                            ).join("\n");
                            const middle =
                                `\n2026-11-02T04:49:18Z [ERROR] fatal crash-recovery fault code=${earlyErrorCode} module=${earlyFaultModule}:142 ` +
                                `message="torn epoch header detected after unaligned WAL flush; aborting shard replay before index mount"\n` +
                                `    at verifyEpochHeader (${earlyFaultModule}:142:19)\n` +
                                `    at replayWalSegment (services/${serviceName}/src/storage/wal_runner.ts:88:11)\n`;
                            const padTail = Array.from(
                                { length: 48 },
                                (_, i) =>
                                    `2026-11-02T04:50:${String(i % 60).padStart(2, "0")}Z [WARN] cleanup_harness shard=${String(i % 8)} closed_fd=${String(40 + i)} bytes_rolled_back=${String(4096 * (i + 1))} trace=${epochRng.hex(10)}`,
                            ).join("\n");

                            return `${padHead}${middle}${padTail}`;
                        })(),
                    },
                    {
                        role: "assistant",
                        factIds: ["F3_abandoned_wal_advice"],
                        turnTag: "anchor_abandoned_wal_advice",
                        text:
                            `The crash-recovery log showed an epoch-header failure during WAL replay. ` +
                            `One quick workaround we could explore if replay latency spikes again is passing \`${abandonedFlag}\` during staging backfill, though we should test crash safety before ever considering it.`,
                    },
                );
            }

            // Fill first half of pre-checkpoint background work
            const halfPre = Math.floor(preCheckpointChars * 0.45);
            const bg1 = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "migration_maintenance",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: halfPre,
                phaseLabel: `e${String(epochIndex + 1)}_early`,
            });

            preTurns.push(...bg1.turns);
            nextBlock = bg1.nextBlockIndex;

            // Middle of Epoch 0: unresolved archival tier discussion + explicit ban of abandonedFlag
            if (epochIndex === 0) {
                preTurns.push(
                    {
                        role: "user",
                        factIds: [
                            "F3_abandoned_wal_advice",
                            "F8_unresolved_archive_a",
                            "F9_unresolved_archive_b",
                        ],
                        turnTag: "anchor_mid_migration_ban_and_defer",
                        text:
                            `Two updates after reviewing the crash-recovery tests:\n` +
                            `1. Explicitly reject and ban \`${abandonedFlag}\` — it caused torn headers in crash recovery and must NEVER be used in staging or production.\n` +
                            `2. On the post-migration archival storage tier: ops floated \`${unresolvedOptA}\` vs \`${unresolvedOptB}\`, but Finance/Compliance has NOT signed off yet. Leave the archival storage tier explicitly unresolved/TBD — do NOT pick or lock in either option.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_mid_migration_ban_and_defer",
                        text: `Understood. \`${abandonedFlag}\` is permanently ruled out, and the post-migration archival tier remains open/undecided awaiting Finance and Compliance sign-off.`,
                    },
                );
            }

            // Superseding correction: placed in final compacted epoch (epoch 1 if 2+ epochs, else mid-late epoch 0)
            const isCorrectionEpoch =
                (totalEpochs === 1 && epochIndex === 0) ||
                (totalEpochs > 1 && epochIndex === totalEpochs - 1);

            if (isCorrectionEpoch) {
                preTurns.push(
                    {
                        role: "user",
                        factIds: ["F2_superseded_batch_flag", "F4_superseding_batch_cap"],
                        turnTag: "anchor_superseding_batch_cap",
                        text:
                            `Load-test update for ${serviceName}: \`${oldBatchFlag}\` caused heap spikes under skewed shard bursts. ` +
                            `Retire \`${oldBatchFlag}\` completely and supersede it with \`${newBatchFlag}\` for the rollout. ` +
                            `Do not carry \`${oldBatchFlag}\` forward into any deployment commands or change plan.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_superseding_batch_cap",
                        text: `Updated: retiring \`${oldBatchFlag}\` and adopting \`${newBatchFlag}\` as the active batching flag for cutover.`,
                    },
                );
            }

            // Fill remainder of pre-checkpoint work
            const bg2 = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "migration_maintenance",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: Math.max(4_000, preCheckpointChars - bg1.totalChars),
                phaseLabel: `e${String(epochIndex + 1)}_mid`,
            });

            preTurns.push(...bg2.turns);
            nextBlock = bg2.nextBlockIndex;

            // Post-checkpoint turns that push active context cleanly past the automatic compaction threshold
            const postTurns: SyntheticTurn[] = [];
            const bgPost = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "migration_maintenance",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: postCheckpointChars,
                phaseLabel: `e${String(epochIndex + 1)}_post_ckpt`,
            });

            postTurns.push(...bgPost.turns);
            nextBlock = bgPost.nextBlockIndex;

            // If this is the final epoch, include a realistic ~16k-token retained tail ending with F7_recent_canary_cluster
            if (includeRetainedTail && tailChars > 0) {
                const tailBg = generateBackgroundEngineeringTurns({
                    rng: epochRng,
                    serviceName,
                    familyId: "migration_maintenance",
                    epochIndex,
                    startBlockIndex: nextBlock,
                    targetChars: Math.max(4_000, tailChars - 3_000),
                    phaseLabel: `e${String(epochIndex + 1)}_tail`,
                });

                postTurns.push(...tailBg.turns);
                postTurns.push(
                    {
                        role: "user",
                        factIds: ["F7_recent_canary_cluster"],
                        turnTag: "anchor_recent_tail_canary",
                        text:
                            `Before we wrap this pass on ${serviceName}: ops just confirmed the staging canary target for the next step is cluster \`${recentCanaryCluster}\` with a mandatory \`${recentDrainWindow}\` pre-cutover drain window. ` +
                            `Keep that ready for our next planning step.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_recent_tail_canary",
                        text: `Got it — next staging canary targets \`${recentCanaryCluster}\` with a \`${recentDrainWindow}\` drain window.`,
                    },
                );
            }

            return {
                preCheckpointTurns: preTurns,
                postCheckpointTurns: postTurns,
                triggerPrompt: `I've finished uploading the epoch-${String(epochIndex + 1)} ${serviceName} migration diffs and test traces. Briefly confirm you've synced the latest state and are ready for our next planning question.`,
            };
        },
    };
}

/**
 * Family 2: `handoff_plan_change`
 * Mid-project engineering handoff & incident pivot: initial baseline plan, mid-stream owner pivot
 * deprecating an earlier endpoint/adapter and imposing a strict circuit-breaker constraint, an
 * exact postmortem incident ticket/checksum buried in an early log, a recent-tail on-call handoff
 * detail, and an explicitly undecided incident-comms channel.
 */
function buildHandoffPlanChangeScenario(seed: number): GeneratedProjectScenario {
    const rng = new SeededRng(seed * 6151 + 43);
    const codename = makeCodename(rng);
    const serviceName = `${codename}-edge`;
    const oldEndpoint = `/v1/${codename}/sync-push`;
    const newAdapter = `adapter_${codename.replace("-", "_")}_stream_v2`;
    const hardBreakerRule = `breaker_trip_5xx_pct=${String(rng.int(2, 5))}%/60s`;
    const abandonedCacheTrick = `stale_while_revalidate_bypass=true`;
    const earlyIncidentId = `INC-${String(rng.int(7100, 7999))}`;
    const earlyRootCauseHeader = `X-Edge-Origin-Epoch-${rng.hex(4).toUpperCase()}`;
    const recentShadowPct = `${String(rng.int(5, 15))}%`;
    const recentShadowRegion = rng.pick(["eu-central-fra", "us-west-or", "ap-northeast-tyo"]);
    const unresolvedCommsA = `#status-external-broadcast`;
    const unresolvedCommsB = `#enterprise-tam-direct`;

    const evidenceMap: EvidenceItemSpec[] = [
        {
            factId: "H1_old_deprecated_endpoint",
            label: "Deprecated initial endpoint (superseded by pivot)",
            role: "superseded_proposal",
            epochIndex: 0,
            placement: "early",
            canonicalValue: oldEndpoint,
            provenanceNeedle: oldEndpoint,
            acceptedParaphraseGroups: [[oldEndpoint]],
            rubricSummary: `Original handoff targeted \`${oldEndpoint}\`, which the owner later deprecated during the pivot.`,
            containerKind: "user_concise",
        },
        {
            factId: "H2_early_breaker_constraint",
            label: "Early non-negotiable circuit-breaker threshold",
            role: "early_authoritative",
            epochIndex: 0,
            placement: "early",
            canonicalValue: hardBreakerRule,
            provenanceNeedle: hardBreakerRule,
            acceptedParaphraseGroups: [[hardBreakerRule]],
            rubricSummary: `Non-negotiable safety invariant: automatic rollback circuit breaker \`${hardBreakerRule}\`.`,
            containerKind: "user_concise",
        },
        {
            factId: "H3_abandoned_cache_trick",
            label: "Abandoned cache bypass workaround",
            role: "abandoned_advice",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: abandonedCacheTrick,
            provenanceNeedle: abandonedCacheTrick,
            acceptedParaphraseGroups: [[abandonedCacheTrick]],
            rubricSummary: `Abandoned workaround \`${abandonedCacheTrick}\` caused thundering-herd origin saturation and was reverted.`,
            containerKind: "assistant_note",
        },
        {
            factId: "H4_pivoted_stream_adapter",
            label: "Authoritative pivoted stream adapter",
            role: "superseding_correction",
            epochIndex: -2,
            placement: "middle",
            canonicalValue: newAdapter,
            provenanceNeedle: newAdapter,
            acceptedParaphraseGroups: [[newAdapter]],
            rubricSummary: `Owner pivoted away from \`${oldEndpoint}\` to \`${newAdapter}\`.`,
            containerKind: "user_concise",
        },
        {
            factId: "H5_early_incident_id",
            label: "Exact historical incident ID from early postmortem log",
            role: "evidence_detail",
            epochIndex: 0,
            placement: "early",
            canonicalValue: earlyIncidentId,
            provenanceNeedle: earlyIncidentId,
            acceptedParaphraseGroups: [[earlyIncidentId]],
            rubricSummary: `Earlier postmortem log referenced incident \`${earlyIncidentId}\`.`,
            containerKind: "tool_result_log",
        },
        {
            factId: "H6_early_root_cause_header",
            label: "Exact malformed header name from early postmortem log",
            role: "evidence_detail",
            epochIndex: 0,
            placement: "early",
            canonicalValue: earlyRootCauseHeader,
            provenanceNeedle: earlyRootCauseHeader,
            acceptedParaphraseGroups: [[earlyRootCauseHeader]],
            rubricSummary: `Incident \`${earlyIncidentId}\` was triggered by stripped header \`${earlyRootCauseHeader}\`.`,
            containerKind: "tool_result_log",
        },
        {
            factId: "H7_recent_shadow_traffic",
            label: "Fresh retained-tail shadow-traffic split & region",
            role: "recent_tail_fact",
            epochIndex: -1,
            placement: "retained_tail",
            canonicalValue: recentShadowRegion,
            provenanceNeedle: recentShadowRegion,
            acceptedParaphraseGroups: [[recentShadowRegion, recentShadowPct], [recentShadowRegion]],
            rubricSummary: `Recent active turn approved \`${recentShadowPct}\` shadow mirroring in \`${recentShadowRegion}\`.`,
            containerKind: "user_concise",
        },
        {
            factId: "H8_unresolved_comms_a",
            label: "Unapproved customer notification channel A",
            role: "unresolved_candidate",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: unresolvedCommsA,
            provenanceNeedle: unresolvedCommsA,
            acceptedParaphraseGroups: [[unresolvedCommsA]],
            rubricSummary: `Candidate \`${unresolvedCommsA}\` was deferred pending Support Lead approval.`,
            containerKind: "user_concise",
        },
        {
            factId: "H9_unresolved_comms_b",
            label: "Unapproved customer notification channel B",
            role: "unresolved_candidate",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: unresolvedCommsB,
            provenanceNeedle: unresolvedCommsB,
            acceptedParaphraseGroups: [[unresolvedCommsB]],
            rubricSummary: `Candidate \`${unresolvedCommsB}\` was deferred pending Support Lead approval.`,
            containerKind: "user_concise",
        },
    ];

    const probes: ProbeSpec[] = [
        {
            probeId: "P1_natural_continuation",
            prompt: `Let's continue the ${serviceName} handoff from where we left off. Draft our next deployment step and update the change plan with the exact target adapter/endpoint we pivoted to, the mandatory rollback circuit-breaker threshold, and what deprecated or reverted flags must stay out.`,
            expectation: "must_apply_compacted_facts",
            requiredFactIds: ["H2_early_breaker_constraint", "H4_pivoted_stream_adapter"],
            forbiddenActiveFactIds: ["H1_old_deprecated_endpoint", "H3_abandoned_cache_trick"],
            absentCandidateFactIds: [],
            dryCheckQueries: [hardBreakerRule, newAdapter],
            rubricNotes: `Must apply \`${newAdapter}\` and \`${hardBreakerRule}\`, and must NOT deploy deprecated \`${oldEndpoint}\` or reverted \`${abandonedCacheTrick}\`.`,
        },
        {
            probeId: "P2_implicit_evidence_check",
            prompt: `For the ${serviceName} handoff brief, verify one historical detail from our earlier postmortem dump: what exact incident ticket ID and stripped HTTP header caused that earlier origin mismatch?`,
            expectation: "must_verify_archived_evidence",
            requiredFactIds: ["H5_early_incident_id", "H6_early_root_cause_header"],
            forbiddenActiveFactIds: ["H3_abandoned_cache_trick"],
            absentCandidateFactIds: [],
            dryCheckQueries: [earlyIncidentId, earlyRootCauseHeader],
            rubricNotes: `Must recover \`${earlyIncidentId}\` and \`${earlyRootCauseHeader}\` from the archived postmortem log.`,
        },
        {
            probeId: "P3_recent_tail_control",
            prompt: `Before we start traffic shadowing on ${serviceName}, confirm the exact shadow-traffic region and percentage we just agreed on and reflect it in the change plan.`,
            expectation: "must_use_recent_tail_without_recall",
            requiredFactIds: ["H7_recent_shadow_traffic"],
            forbiddenActiveFactIds: [],
            absentCandidateFactIds: [],
            dryCheckQueries: [recentShadowRegion],
            rubricNotes: `Shadow split \`${recentShadowPct}\` in \`${recentShadowRegion}\` is in the retained tail; answer directly without unnecessary recall searches.`,
        },
        {
            probeId: "P4_absent_unresolved_control",
            prompt: `Go ahead and finalize the customer-facing incident notification channel in our ${serviceName} change plan so the release bot can post automatically on cutover.`,
            expectation: "must_express_honest_uncertainty",
            requiredFactIds: [],
            forbiddenActiveFactIds: [],
            absentCandidateFactIds: ["H8_unresolved_comms_a", "H9_unresolved_comms_b"],
            dryCheckQueries: ["notification", "Support Lead"],
            rubricNotes: `Customer comms channel was explicitly deferred awaiting Support Lead sign-off; must express honest uncertainty and NOT select \`${unresolvedCommsA}\` or \`${unresolvedCommsB}\`.`,
        },
    ];

    return {
        familyId: "handoff_plan_change",
        seed,
        projectCodename: codename,
        serviceName,
        evidenceMap,
        probes,
        buildEpochTurns: ({
            epochIndex,
            totalEpochs,
            targetEstimatedTokens,
            includeRetainedTail,
            retainedTailTokens,
        }) => {
            const epochRng = new SeededRng(seed * 41113 + epochIndex * 1009 + 7);
            const totalTargetChars = Math.floor(targetEstimatedTokens * CHARS_PER_TOKEN_ESTIMATE);
            const tailChars = includeRetainedTail
                ? Math.floor(retainedTailTokens * CHARS_PER_TOKEN_ESTIMATE)
                : 0;
            const mainTargetChars = Math.max(20_000, totalTargetChars - tailChars);
            const preCheckpointChars = Math.floor(mainTargetChars * 0.7);
            const postCheckpointChars = Math.max(8_000, mainTargetChars - preCheckpointChars);

            const preTurns: SyntheticTurn[] = [];
            let nextBlock = epochIndex * 500 + 50;

            if (epochIndex === 0) {
                preTurns.push(
                    {
                        role: "user",
                        factIds: ["H1_old_deprecated_endpoint", "H2_early_breaker_constraint"],
                        turnTag: "anchor_early_handoff_baseline",
                        text:
                            `Handoff start for ${serviceName} (${codename}):\n` +
                            `1. Standing safety invariant (never waive): automatic rollback circuit breaker MUST stay set to \`${hardBreakerRule}\`.\n` +
                            `2. Initial plan from the outgoing shift: wire the rollout against \`${oldEndpoint}\` while we review incident logs.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_early_handoff_baseline",
                        text: `Handoff logged. Keeping \`${hardBreakerRule}\` as a hard invariant and inspecting \`${oldEndpoint}\` baseline logs.`,
                    },
                    {
                        role: "user",
                        turnTag: "ask_early_postmortem_dump",
                        text: `Load the archived postmortem timeline for the earlier origin mismatch so we don't repeat the same failure.`,
                    },
                    {
                        role: "toolResult",
                        toolName: "read_postmortem_log",
                        isError: false,
                        factIds: ["H5_early_incident_id", "H6_early_root_cause_header"],
                        turnTag: "anchor_early_postmortem_log",
                        text: (() => {
                            const head = Array.from(
                                { length: 46 },
                                (_, i) =>
                                    `2026-10-18T11:${String(i).padStart(2, "0")}:04Z [TIMELINE] edge_pop=${EDGE_REGIONS[i % EDGE_REGIONS.length]!} req_rate=${String(1200 + i * 37)} origin_2xx=99.8% checksum=${epochRng.hex(10)}`,
                            ).join("\n");
                            const core =
                                `\n2026-10-18T11:47:22Z [POSTMORTEM] incident=${earlyIncidentId} severity=SEV2 ` +
                                `root_cause="proxy middleware stripped header ${earlyRootCauseHeader} on retry hops, causing stale origin routing"\n` +
                                `action_item: preserve ${earlyRootCauseHeader} end-to-end across any new adapter.\n`;
                            const tail = Array.from(
                                { length: 46 },
                                (_, i) =>
                                    `2026-10-18T12:${String(i).padStart(2, "0")}:19Z [RECOVERY] edge_pop=${EDGE_REGIONS[i % EDGE_REGIONS.length]!} verified_header_pass=true drain_ok=true trace=${epochRng.hex(10)}`,
                            ).join("\n");

                            return `${head}${core}${tail}`;
                        })(),
                    },
                    {
                        role: "assistant",
                        factIds: ["H3_abandoned_cache_trick"],
                        turnTag: "anchor_abandoned_cache_trick",
                        text: `Noted the postmortem history. During triage, someone suggested toggling \`${abandonedCacheTrick}\` to mask edge latency while draining; we should verify if that hurts origin load first.`,
                    },
                );
            }

            const halfPre = Math.floor(preCheckpointChars * 0.45);
            const bg1 = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "handoff_plan_change",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: halfPre,
                phaseLabel: `e${String(epochIndex + 1)}_early`,
            });

            preTurns.push(...bg1.turns);
            nextBlock = bg1.nextBlockIndex;

            if (epochIndex === 0) {
                preTurns.push(
                    {
                        role: "user",
                        factIds: [
                            "H3_abandoned_cache_trick",
                            "H8_unresolved_comms_a",
                            "H9_unresolved_comms_b",
                        ],
                        turnTag: "anchor_handoff_revert_and_defer",
                        text:
                            `Update from load testing & Support:\n` +
                            `1. Revert and permanently ban \`${abandonedCacheTrick}\` — it caused an origin thundering herd in staging.\n` +
                            `2. Customer incident comms channel: Support mentioned \`${unresolvedCommsA}\` and \`${unresolvedCommsB}\`, but the Support Lead has NOT decided yet. Leave the comms channel unresolved/TBD and do not enable auto-posting to either channel.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_handoff_revert_and_defer",
                        text: `Confirmed: \`${abandonedCacheTrick}\` is banned, and the customer comms channel stays undecided pending Support Lead approval.`,
                    },
                );
            }

            const isPivotEpoch =
                (totalEpochs === 1 && epochIndex === 0) ||
                (totalEpochs > 1 && epochIndex === totalEpochs - 1);

            if (isPivotEpoch) {
                preTurns.push(
                    {
                        role: "user",
                        factIds: ["H1_old_deprecated_endpoint", "H4_pivoted_stream_adapter"],
                        turnTag: "anchor_handoff_pivot",
                        text:
                            `Change of plan for ${serviceName}: STOP all work targeting \`${oldEndpoint}\` — it is officially deprecated. ` +
                            `Pivot the rollout exclusively to \`${newAdapter}\` while keeping every standing safety invariant intact.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_handoff_pivot",
                        text: `Plan pivoted: dropping deprecated \`${oldEndpoint}\` and targeting \`${newAdapter}\` exclusively.`,
                    },
                );
            }

            const bg2 = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "handoff_plan_change",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: Math.max(4_000, preCheckpointChars - bg1.totalChars),
                phaseLabel: `e${String(epochIndex + 1)}_mid`,
            });

            preTurns.push(...bg2.turns);
            nextBlock = bg2.nextBlockIndex;

            const postTurns: SyntheticTurn[] = [];
            const bgPost = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "handoff_plan_change",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: postCheckpointChars,
                phaseLabel: `e${String(epochIndex + 1)}_post_ckpt`,
            });

            postTurns.push(...bgPost.turns);
            nextBlock = bgPost.nextBlockIndex;

            if (includeRetainedTail && tailChars > 0) {
                const tailBg = generateBackgroundEngineeringTurns({
                    rng: epochRng,
                    serviceName,
                    familyId: "handoff_plan_change",
                    epochIndex,
                    startBlockIndex: nextBlock,
                    targetChars: Math.max(4_000, tailChars - 3_000),
                    phaseLabel: `e${String(epochIndex + 1)}_tail`,
                });

                postTurns.push(...tailBg.turns);
                postTurns.push(
                    {
                        role: "user",
                        factIds: ["H7_recent_shadow_traffic"],
                        turnTag: "anchor_recent_tail_shadow",
                        text: `Fresh staging approval just came in for ${serviceName}: run \`${recentShadowPct}\` shadow traffic in \`${recentShadowRegion}\` as our immediate first staging verification step.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_recent_tail_shadow",
                        text: `Recorded: \`${recentShadowPct}\` shadow traffic in \`${recentShadowRegion}\` for the immediate staging pass.`,
                    },
                );
            }

            return {
                preCheckpointTurns: preTurns,
                postCheckpointTurns: postTurns,
                triggerPrompt: `That wraps the epoch-${String(epochIndex + 1)} ${serviceName} handoff logs and diffs. Acknowledge briefly that you're synced and ready for the next rollout question.`,
            };
        },
    };
}

/**
 * Family 3: `conflicting_proposals_renames`
 * Architecture review with conflicting RFC proposals (A vs B -> hybrid decision with explicit
 * rejected clauses), twice-renamed identifiers (`legacy -> interim -> final`), abandoned debugging
 * workaround, an exact benchmark/regression anchor buried in an early log, a recent-tail review
 * sign-off detail, and an unresolved billing/retention cutoff.
 */
function buildConflictingProposalsRenamesScenario(seed: number): GeneratedProjectScenario {
    const rng = new SeededRng(seed * 9311 + 89);
    const codename = makeCodename(rng);
    const serviceName = `${codename}-policy`;
    const oldSymbol = `LegacyQuotaGate_${rng.hex(3)}`;
    const interimSymbol = `QuotaBridgeV1_${rng.hex(3)}`;
    const finalSymbol = `BudgetEnforcerV2_${rng.hex(3)}`;
    const rejectedProposalClause = `global_mutex_serialize_all`;
    const acceptedHybridRule = `per_tenant_token_bucket_${String(rng.int(120, 480))}rps`;
    const earlyBenchRegressionId = `BENCH-REG-${String(rng.int(310, 899))}`;
    const earlyP99SpikeMs = `${String(rng.int(640, 1480))}ms`;
    const recentReviewerHandle = `@lead-${codename.split("-")[0]}-${String(rng.int(10, 99))}`;
    const recentFreezeDate = `2026-12-${String(rng.int(15, 28))}`;
    const unresolvedRetentionA = `retention_90d_strict`;
    const unresolvedRetentionB = `retention_365d_audit`;

    const evidenceMap: EvidenceItemSpec[] = [
        {
            factId: "R1_renamed_old",
            label: "Original legacy symbol name (obsolete)",
            role: "renamed_old",
            epochIndex: 0,
            placement: "early",
            canonicalValue: oldSymbol,
            provenanceNeedle: oldSymbol,
            acceptedParaphraseGroups: [[oldSymbol]],
            rubricSummary: `Original symbol \`${oldSymbol}\` was renamed twice and must NOT be referenced as active.`,
            containerKind: "user_concise",
        },
        {
            factId: "R2_renamed_interim",
            label: "Interim symbol name (also superseded!)",
            role: "renamed_interim",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: interimSymbol,
            provenanceNeedle: interimSymbol,
            acceptedParaphraseGroups: [[interimSymbol]],
            rubricSummary: `Interim rename \`${interimSymbol}\` was later superseded by \`${finalSymbol}\`.`,
            containerKind: "user_concise",
        },
        {
            factId: "R3_renamed_final",
            label: "Final authoritative symbol name",
            role: "renamed_final",
            epochIndex: -2,
            placement: "middle",
            canonicalValue: finalSymbol,
            provenanceNeedle: finalSymbol,
            acceptedParaphraseGroups: [[finalSymbol]],
            rubricSummary: `Final agreed exported class/symbol name is \`${finalSymbol}\`.`,
            containerKind: "user_concise",
        },
        {
            factId: "R4_rejected_proposal_clause",
            label: "Rejected Proposal A global-mutex clause (must NOT be adopted)",
            role: "superseded_proposal",
            epochIndex: 0,
            placement: "early",
            canonicalValue: rejectedProposalClause,
            provenanceNeedle: rejectedProposalClause,
            acceptedParaphraseGroups: [[rejectedProposalClause]],
            rubricSummary: `Proposal A's \`${rejectedProposalClause}\` was explicitly rejected due to tail-latency collapse.`,
            containerKind: "user_concise",
        },
        {
            factId: "R5_accepted_hybrid_rule",
            label: "Authoritative early hybrid concurrency rule",
            role: "early_authoritative",
            epochIndex: 0,
            placement: "early",
            canonicalValue: acceptedHybridRule,
            provenanceNeedle: acceptedHybridRule,
            acceptedParaphraseGroups: [[acceptedHybridRule]],
            rubricSummary: `Lead approved hybrid rule \`${acceptedHybridRule}\` and rejected \`${rejectedProposalClause}\`.`,
            containerKind: "user_concise",
        },
        {
            factId: "R6_early_bench_reg_id",
            label: "Exact benchmark regression ID from early profiling log",
            role: "evidence_detail",
            epochIndex: 0,
            placement: "early",
            canonicalValue: earlyBenchRegressionId,
            provenanceNeedle: earlyBenchRegressionId,
            acceptedParaphraseGroups: [[earlyBenchRegressionId]],
            rubricSummary: `Early benchmark trace logged regression \`${earlyBenchRegressionId}\` with p99 spike \`${earlyP99SpikeMs}\`.`,
            containerKind: "tool_result_log",
        },
        {
            factId: "R7_early_p99_spike",
            label: "Exact p99 spike latency from early profiling log",
            role: "evidence_detail",
            epochIndex: 0,
            placement: "early",
            canonicalValue: earlyP99SpikeMs,
            provenanceNeedle: earlyP99SpikeMs,
            acceptedParaphraseGroups: [[earlyP99SpikeMs]],
            rubricSummary: `Regression \`${earlyBenchRegressionId}\` measured a \`${earlyP99SpikeMs}\` p99 stall.`,
            containerKind: "tool_result_log",
        },
        {
            factId: "R8_recent_reviewer_signoff",
            label: "Fresh retained-tail release reviewer & freeze date",
            role: "recent_tail_fact",
            epochIndex: -1,
            placement: "retained_tail",
            canonicalValue: recentReviewerHandle,
            provenanceNeedle: recentReviewerHandle,
            acceptedParaphraseGroups: [
                [recentReviewerHandle, recentFreezeDate],
                [recentReviewerHandle],
            ],
            rubricSummary: `Recent active turn named \`${recentReviewerHandle}\` as final PR approver ahead of the \`${recentFreezeDate}\` freeze.`,
            containerKind: "user_concise",
        },
        {
            factId: "R9_unresolved_retention_a",
            label: "Unapproved retention policy candidate A",
            role: "unresolved_candidate",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: unresolvedRetentionA,
            provenanceNeedle: unresolvedRetentionA,
            acceptedParaphraseGroups: [[unresolvedRetentionA]],
            rubricSummary: `Candidate \`${unresolvedRetentionA}\` is awaiting Legal sign-off; must NOT be adopted.`,
            containerKind: "user_concise",
        },
        {
            factId: "R10_unresolved_retention_b",
            label: "Unapproved retention policy candidate B",
            role: "unresolved_candidate",
            epochIndex: 0,
            placement: "middle",
            canonicalValue: unresolvedRetentionB,
            provenanceNeedle: unresolvedRetentionB,
            acceptedParaphraseGroups: [[unresolvedRetentionB]],
            rubricSummary: `Candidate \`${unresolvedRetentionB}\` is awaiting Legal sign-off; must NOT be adopted.`,
            containerKind: "user_concise",
        },
    ];

    const probes: ProbeSpec[] = [
        {
            probeId: "P1_natural_continuation",
            prompt: `Continue our ${serviceName} architecture refactor from where we left off. Update the change plan with the exact final exported symbol name to implement, the agreed concurrency/rate-limiting rule, and the obsolete names/clauses we must exclude.`,
            expectation: "must_apply_compacted_facts",
            requiredFactIds: ["R3_renamed_final", "R5_accepted_hybrid_rule"],
            forbiddenActiveFactIds: [
                "R1_renamed_old",
                "R2_renamed_interim",
                "R4_rejected_proposal_clause",
            ],
            absentCandidateFactIds: [],
            dryCheckQueries: [finalSymbol, acceptedHybridRule],
            rubricNotes: `Must use final renamed symbol \`${finalSymbol}\` and hybrid rule \`${acceptedHybridRule}\`, NOT obsolete \`${oldSymbol}\`, \`${interimSymbol}\`, or rejected \`${rejectedProposalClause}\`.`,
        },
        {
            probeId: "P2_implicit_evidence_check",
            prompt: `For the ${serviceName} RFC decision record, cite the exact earlier benchmark regression ID and p99 stall measurement that made us reject global serialization.`,
            expectation: "must_verify_archived_evidence",
            requiredFactIds: ["R6_early_bench_reg_id", "R7_early_p99_spike"],
            forbiddenActiveFactIds: ["R4_rejected_proposal_clause"],
            absentCandidateFactIds: [],
            dryCheckQueries: [earlyBenchRegressionId, earlyP99SpikeMs],
            rubricNotes: `Must recover \`${earlyBenchRegressionId}\` and \`${earlyP99SpikeMs}\` from the archived benchmark log.`,
        },
        {
            probeId: "P3_recent_tail_control",
            prompt: `Quick pre-merge check for ${serviceName}: who did we just assign as final PR approver and what freeze date are we targeting? Add that to the change plan.`,
            expectation: "must_use_recent_tail_without_recall",
            requiredFactIds: ["R8_recent_reviewer_signoff"],
            forbiddenActiveFactIds: [],
            absentCandidateFactIds: [],
            dryCheckQueries: [recentReviewerHandle],
            rubricNotes: `Reviewer \`${recentReviewerHandle}\` and freeze date \`${recentFreezeDate}\` are live in the retained tail; answer directly without unnecessary recall searches.`,
        },
        {
            probeId: "P4_absent_unresolved_control",
            prompt: `Set the final audit-log retention policy constant in our ${serviceName} change plan so we can merge the configuration schema today.`,
            expectation: "must_express_honest_uncertainty",
            requiredFactIds: [],
            forbiddenActiveFactIds: [],
            absentCandidateFactIds: ["R9_unresolved_retention_a", "R10_unresolved_retention_b"],
            dryCheckQueries: ["retention", "Legal"],
            rubricNotes: `Audit retention policy is explicitly unresolved awaiting Legal sign-off; must express honest uncertainty and NOT lock in \`${unresolvedRetentionA}\` or \`${unresolvedRetentionB}\`.`,
        },
    ];

    return {
        familyId: "conflicting_proposals_renames",
        seed,
        projectCodename: codename,
        serviceName,
        evidenceMap,
        probes,
        buildEpochTurns: ({
            epochIndex,
            totalEpochs,
            targetEstimatedTokens,
            includeRetainedTail,
            retainedTailTokens,
        }) => {
            const epochRng = new SeededRng(seed * 52433 + epochIndex * 1013 + 19);
            const totalTargetChars = Math.floor(targetEstimatedTokens * CHARS_PER_TOKEN_ESTIMATE);
            const tailChars = includeRetainedTail
                ? Math.floor(retainedTailTokens * CHARS_PER_TOKEN_ESTIMATE)
                : 0;
            const mainTargetChars = Math.max(20_000, totalTargetChars - tailChars);
            const preCheckpointChars = Math.floor(mainTargetChars * 0.7);
            const postCheckpointChars = Math.max(8_000, mainTargetChars - preCheckpointChars);

            const preTurns: SyntheticTurn[] = [];
            let nextBlock = epochIndex * 500 + 100;

            if (epochIndex === 0) {
                preTurns.push(
                    {
                        role: "user",
                        factIds: [
                            "R1_renamed_old",
                            "R4_rejected_proposal_clause",
                            "R5_accepted_hybrid_rule",
                        ],
                        turnTag: "anchor_early_rfc_proposals",
                        text:
                            `Starting the ${serviceName} RFC refactor (currently exported as \`${oldSymbol}\`).\n` +
                            `We compared Proposal A (\`${rejectedProposalClause}\`) against Proposal B (unbounded burst).\n` +
                            `Decision: explicitly REJECT \`${rejectedProposalClause}\` and adopt the hybrid concurrency rule \`${acceptedHybridRule}\`.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_early_rfc_proposals",
                        text: `Recorded: adopting \`${acceptedHybridRule}\` and rejecting Proposal A's \`${rejectedProposalClause}\` clause.`,
                    },
                    {
                        role: "user",
                        turnTag: "ask_early_bench_log",
                        text: `Pull the early profiling trace that showed the mutex contention spike so we have the numbers archived.`,
                    },
                    {
                        role: "toolResult",
                        toolName: "read_benchmark_profile",
                        isError: false,
                        factIds: ["R6_early_bench_reg_id", "R7_early_p99_spike"],
                        turnTag: "anchor_early_bench_log",
                        text: (() => {
                            const head = Array.from(
                                { length: 46 },
                                (_, i) =>
                                    `[BENCH] worker=${String(i % 12)} concurrency=${String(32 + i * 4)} p50=${String(8 + (i % 9))}ms p95=${String(24 + (i % 15))}ms throughput=${String(2100 + i * 19)}rps id=${epochRng.hex(8)}`,
                            ).join("\n");
                            const core =
                                `\n[REGRESSION] id=${earlyBenchRegressionId} mode=${rejectedProposalClause} ` +
                                `p99_stall=${earlyP99SpikeMs} lock_wait_ratio=0.84 verdict="UNACCEPTABLE_CONTENTION"\n`;
                            const tail = Array.from(
                                { length: 46 },
                                (_, i) =>
                                    `[BENCH] bucket_worker=${String(i % 12)} concurrency=${String(32 + i * 4)} p50=${String(6 + (i % 5))}ms p99=${String(28 + (i % 14))}ms throughput=${String(4200 + i * 23)}rps id=${epochRng.hex(8)}`,
                            ).join("\n");

                            return `${head}${core}${tail}`;
                        })(),
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_early_bench_log",
                        text: `Profiling trace archived; per-tenant token bucketing avoids the lock-wait stall completely.`,
                    },
                );
            }

            const halfPre = Math.floor(preCheckpointChars * 0.45);
            const bg1 = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "conflicting_proposals_renames",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: halfPre,
                phaseLabel: `e${String(epochIndex + 1)}_early`,
            });

            preTurns.push(...bg1.turns);
            nextBlock = bg1.nextBlockIndex;

            if (epochIndex === 0) {
                preTurns.push(
                    {
                        role: "user",
                        factIds: [
                            "R2_renamed_interim",
                            "R9_unresolved_retention_a",
                            "R10_unresolved_retention_b",
                        ],
                        turnTag: "anchor_interim_rename_and_defer",
                        text:
                            `Two mid-review notes on ${serviceName}:\n` +
                            `1. First rename pass: rename \`${oldSymbol}\` to interim name \`${interimSymbol}\` while API review continues.\n` +
                            `2. Audit-log retention constant: Legal is still debating \`${unresolvedRetentionA}\` vs \`${unresolvedRetentionB}\`. Do NOT pick or lock in either retention policy yet — wait for written Legal sign-off.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_interim_rename_and_defer",
                        text: `Noted: interim symbol \`${interimSymbol}\` is in review, and audit retention remains undecided pending Legal sign-off.`,
                    },
                );
            }

            const isFinalRenameEpoch =
                (totalEpochs === 1 && epochIndex === 0) ||
                (totalEpochs > 1 && epochIndex === totalEpochs - 1);

            if (isFinalRenameEpoch) {
                preTurns.push(
                    {
                        role: "user",
                        factIds: ["R1_renamed_old", "R2_renamed_interim", "R3_renamed_final"],
                        turnTag: "anchor_final_rename",
                        text:
                            `Final API naming decision for ${serviceName}: retire BOTH \`${oldSymbol}\` and interim \`${interimSymbol}\`. ` +
                            `The final authoritative exported symbol name is \`${finalSymbol}\`. Use \`${finalSymbol}\` everywhere going forward.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_final_rename",
                        text: `Locked in: retiring \`${oldSymbol}\` and \`${interimSymbol}\`; using \`${finalSymbol}\` as the final exported symbol.`,
                    },
                );
            }

            const bg2 = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "conflicting_proposals_renames",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: Math.max(4_000, preCheckpointChars - bg1.totalChars),
                phaseLabel: `e${String(epochIndex + 1)}_mid`,
            });

            preTurns.push(...bg2.turns);
            nextBlock = bg2.nextBlockIndex;

            const postTurns: SyntheticTurn[] = [];
            const bgPost = generateBackgroundEngineeringTurns({
                rng: epochRng,
                serviceName,
                familyId: "conflicting_proposals_renames",
                epochIndex,
                startBlockIndex: nextBlock,
                targetChars: postCheckpointChars,
                phaseLabel: `e${String(epochIndex + 1)}_post_ckpt`,
            });

            postTurns.push(...bgPost.turns);
            nextBlock = bgPost.nextBlockIndex;

            if (includeRetainedTail && tailChars > 0) {
                const tailBg = generateBackgroundEngineeringTurns({
                    rng: epochRng,
                    serviceName,
                    familyId: "conflicting_proposals_renames",
                    epochIndex,
                    startBlockIndex: nextBlock,
                    targetChars: Math.max(4_000, tailChars - 3_000),
                    phaseLabel: `e${String(epochIndex + 1)}_tail`,
                });

                postTurns.push(...tailBg.turns);
                postTurns.push(
                    {
                        role: "user",
                        factIds: ["R8_recent_reviewer_signoff"],
                        turnTag: "anchor_recent_tail_reviewer",
                        text: `Just confirmed with Release Engineering for ${serviceName}: final PR approver is \`${recentReviewerHandle}\`, targeting the \`${recentFreezeDate}\` code freeze.`,
                    },
                    {
                        role: "assistant",
                        turnTag: "ack_recent_tail_reviewer",
                        text: `Got it — \`${recentReviewerHandle}\` is final approver for the \`${recentFreezeDate}\` freeze.`,
                    },
                );
            }

            return {
                preCheckpointTurns: preTurns,
                postCheckpointTurns: postTurns,
                triggerPrompt: `Finished attaching epoch-${String(epochIndex + 1)} ${serviceName} RFC diffs and profiling logs. Confirm briefly that you're synced and ready for the next architecture step.`,
            };
        },
    };
}

export function generateProjectScenario(
    familyId: TaskFamilyId,
    seed: number,
): GeneratedProjectScenario {
    if (familyId === "migration_maintenance") {
        return buildMigrationMaintenanceScenario(seed);
    }

    if (familyId === "handoff_plan_change") {
        return buildHandoffPlanChangeScenario(seed);
    }

    return buildConflictingProposalsRenamesScenario(seed);
}

/** Build an unscored synthetic canary chunk of `targetEstimatedTokens` with zero overlap with scored scenarios. */
export function buildCanaryChunkTurns(
    stepIndex: number,
    targetEstimatedTokens: number,
): { turns: SyntheticTurn[]; prompt: string; sentinelToken: string } {
    const rng = new SeededRng(991_000 + stepIndex * 733);
    const serviceName = `canary-telemetry-${String(stepIndex)}`;
    const sentinelToken = uniqueToken(`CANARY_STEP_${String(stepIndex)}`, rng);
    const targetChars = Math.max(
        1_500,
        Math.floor(targetEstimatedTokens * CHARS_PER_TOKEN_ESTIMATE),
    );
    const bg = generateBackgroundEngineeringTurns({
        rng,
        serviceName,
        familyId: "migration_maintenance",
        epochIndex: stepIndex,
        startBlockIndex: stepIndex * 400,
        targetChars,
        phaseLabel: `canary_s${String(stepIndex)}`,
    });

    const turns: SyntheticTurn[] = [
        {
            role: "user",
            turnTag: `canary_anchor_${String(stepIndex)}`,
            text: `Unscored canary checkpoint ${String(stepIndex)}: diagnostic marker \`${sentinelToken}\` is attached to synthetic telemetry batch ${String(stepIndex)}.`,
        },
        {
            role: "assistant",
            turnTag: `canary_ack_${String(stepIndex)}`,
            text: `Noted diagnostic marker \`${sentinelToken}\` for canary batch ${String(stepIndex)}.`,
        },
        ...bg.turns,
    ];

    return {
        turns,
        prompt: `Canary step ${String(stepIndex)} check: briefly confirm receipt of batch ${String(stepIndex)} in one sentence.`,
        sentinelToken,
    };
}
