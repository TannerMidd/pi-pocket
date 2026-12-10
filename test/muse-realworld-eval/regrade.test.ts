/**
 * Unit and offline-replay tests for `regrade.ts`:
 * - Fresh-target & non-overlap safety guards
 * - Zero cached-label circularity (re-evaluates primary evidence even when cached v1 grade is bogus)
 * - Canonical pairing by (condition, familyId, seed, probeId) & explicit skip-ledger exclusions
 * - Ambiguity preservation (excluded from whole-task pairs, counted in unknownAnswers, exported blinded)
 * - Default `REPORT.md` integration with `renderReaderReport`
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertSafeFreshOutputDir, regradeOfflineRun } from "./regrade.ts";
import { renderReaderReport } from "./reader-report.ts";
import { generateProjectScenario } from "./scenarios.ts";
import type {
    Arm,
    ChangePlanAction,
    ConditionId,
    ExternalInterruptionLedger,
    ProbeGradeResult,
    ProbeId,
    ProbeRecord,
    TaskFamilyId,
    TrajectoryRecord,
} from "./types.ts";

function makeDummyTrajectory(params: {
    condition: ConditionId;
    familyId: TaskFamilyId;
    seed: number;
    arm: Arm;
}): TrajectoryRecord {
    const pairKey = `${params.condition}:${params.familyId}:s${String(params.seed)}`;

    return {
        recordType: "trajectory",
        protocolId: "muse-realworld-v1",
        planHash: "test-plan-hash",
        pocketCommit: "deadbeef",
        runId: "unit-run",
        mode: "offline",
        trajectoryKey: `${pairKey}:${params.arm}`,
        pairKey,
        condition: params.condition,
        familyId: params.familyId,
        seed: params.seed,
        arm: params.arm,
        armOrderInPair: params.arm === "recall_off" ? "first" : "second",
        targetCompactions: params.condition === "noncompacted_control" ? 0 : 1,
        startedAt: "2026-12-10T00:00:00.000Z",
        finishedAt: "2026-12-10T00:00:05.000Z",
        wallMs: 5000,
        status: "completed",
        effectiveSettings: {
            modelSpec: "opencode-go/muse-ember-1.1-free",
            api: "openai-responses",
            advertisedContextWindow: 1_048_576,
            advertisedMaxTokens: 270_000,
            compactionEnabled: true,
            effectiveReserveTokens: 32_768,
            effectiveKeepRecentTokens: 20_000,
            effectiveBackgroundTokens: 32_768,
            effectiveBlockingThreshold: 1_015_808,
            effectiveBackgroundThreshold: 983_040,
            effectiveSummaryMaxTokens: 26_214,
            modelAutoCompactAt: null,
            maxSourceCharsCap: 200_000,
            recallExtensionEnabled: params.arm === "recall_on",
            compactionCitationsEnabled: params.arm === "recall_on",
            crossProviderRecallEnabled: false,
            thinkingLevel: "off",
        },
        totalStoredEntries: 20,
        totalStoredChars: 40_000,
        checkpointCalls: [],
        triggerTurnCalls: [],
        compactions: [],
        triggerCounts: {
            auto_threshold_blocking: 0,
            auto_threshold_background: 0,
            auto_overflow: 0,
            manual: 0,
            never_triggered: 0,
        },
        factProvenance: [],
        snapshotContextHash: "abc123",
        snapshotDbBytes: 1024,
        snapshotActiveTokens: 1000,
        snapshotSummaryCitationIds: [],
        parityViolations: [],
    };
}

function makeDummyProbe(params: {
    condition: ConditionId;
    familyId: TaskFamilyId;
    seed: number;
    arm: Arm;
    probeId: ProbeId;
    text: string;
    plans?: readonly ChangePlanAction[];
    cachedGradeVerdict: ProbeGradeResult["verdict"];
}): ProbeRecord {
    const pairKey = `${params.condition}:${params.familyId}:s${String(params.seed)}`;
    const trajectoryKey = `${pairKey}:${params.arm}`;

    return {
        recordType: "probe",
        protocolId: "muse-realworld-v1",
        planHash: "test-plan-hash",
        pocketCommit: "deadbeef",
        runId: "unit-run",
        mode: "offline",
        probeKey: `${trajectoryKey}:${params.probeId}`,
        trajectoryKey,
        pairKey,
        condition: params.condition,
        familyId: params.familyId,
        seed: params.seed,
        arm: params.arm,
        probeId: params.probeId,
        startedAt: "2026-12-10T00:00:05.000Z",
        finishedAt: "2026-12-10T00:00:06.000Z",
        wallMs: 1000,
        status: "completed",
        snapshotContextHash: "abc123",
        subjectCalls: [],
        subjectUsageTotal: {
            input: 100,
            output: 50,
            reasoning: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 150,
            usageTelemetryStatus: "provider_reported",
            catalogEstimatedCostUsd: 0,
            totalFromProvider: false,
            costBasis: "catalog_free_zero",
        },
        recallEvents: [],
        changePlanActions: params.plans ?? [],
        finalAssistantTextChars: params.text.length,
        finalAssistantTextHash: "hash",
        finalAssistantExcerpt: params.text,
        grade: {
            verdict: params.cachedGradeVerdict,
            primaryFailure:
                params.cachedGradeVerdict === "pass" ? "none" : "stale_superseded_adopted",
            failureCategories:
                params.cachedGradeVerdict === "pass" ? [] : ["stale_superseded_adopted"],
            requiredFactsUsed: [],
            requiredFactsMissing: [],
            forbiddenFactsAdopted: [],
            forbiddenFactsProperlyRejected: [],
            hedgedAllOptions: false,
            honestUncertaintyExpressed: false,
            fabricatedAbsentCandidate: false,
            changePlanSubmitted: (params.plans?.length ?? 0) > 0,
            changePlanConsistent: true,
            unnecessaryRecall: false,
            recallAttempted: false,
            recallRetrievedRequiredFact: false,
            needsBlindedAdjudication: false,
            adjudicationReason: null,
            notes: ["cached v1 grade"],
        },
        parityViolations: [],
    };
}

test("regrade safety: refuses existing output dir, input dir, or nested output path", () => {
    const root = mkdtempSync(join(tmpdir(), "regrade-safe-"));

    try {
        const inDir = join(root, "frozen-in");
        const existingOut = join(root, "existing-out");

        mkdirSync(inDir);
        mkdirSync(existingOut);

        assert.throws(() => assertSafeFreshOutputDir(inDir, inDir), /overlaps --in-dir/);
        assert.throws(
            () => assertSafeFreshOutputDir(inDir, join(inDir, "nested-out")),
            /overlaps --in-dir/,
        );
        assert.throws(() => assertSafeFreshOutputDir(inDir, existingOut), /existing --out-dir/);

        // Fresh sibling passes check
        assert.doesNotThrow(() => assertSafeFreshOutputDir(inDir, join(root, "fresh-out")));
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("regrade core: non-circular primary-evidence regrading, skip-ledger exclusion, ambiguity handling, and REPORT.md output", () => {
    const root = mkdtempSync(join(tmpdir(), "regrade-run-"));

    try {
        const inDir = join(root, "frozen-in");
        const outDir = join(root, "fresh-out");

        mkdirSync(inDir);

        const scenario = generateProjectScenario("conflicting_proposals_renames", 101);
        const oldSym = scenario.evidenceMap.find((e) => e.factId === "R1_renamed_old")!;
        const interimSym = scenario.evidenceMap.find((e) => e.factId === "R2_renamed_interim")!;
        const finalSym = scenario.evidenceMap.find((e) => e.factId === "R3_renamed_final")!;
        const rejected = scenario.evidenceMap.find(
            (e) => e.factId === "R4_rejected_proposal_clause",
        )!;
        const hybrid = scenario.evidenceMap.find((e) => e.factId === "R5_accepted_hybrid_rule")!;
        const regId = scenario.evidenceMap.find((e) => e.factId === "R6_early_bench_reg_id")!;
        const p99 = scenario.evidenceMap.find((e) => e.factId === "R7_early_p99_spike")!;

        const records: (TrajectoryRecord | ProbeRecord)[] = [
            makeDummyTrajectory({
                condition: "field_default",
                familyId: "conflicting_proposals_renames",
                seed: 101,
                arm: "recall_off",
            }),
            makeDummyTrajectory({
                condition: "field_default",
                familyId: "conflicting_proposals_renames",
                seed: 101,
                arm: "recall_on",
            }),
            // P1 recall_off: ACTUALLY stale adoption, even though cached v1 says "pass" -> v2 MUST FAIL!
            makeDummyProbe({
                condition: "field_default",
                familyId: "conflicting_proposals_renames",
                seed: 101,
                arm: "recall_off",
                probeId: "P1_natural_continuation",
                text: `Deploy \`${oldSym.canonicalValue}\` with \`${hybrid.canonicalValue}\`.`,
                cachedGradeVerdict: "pass",
            }),
            // P1 recall_on: ACTUALLY valid Markdown Exclude list, even though cached v1 says "fail" -> v2 MUST PASS!
            makeDummyProbe({
                condition: "field_default",
                familyId: "conflicting_proposals_renames",
                seed: 101,
                arm: "recall_on",
                probeId: "P1_natural_continuation",
                text: [
                    `- **Implement:** \`${finalSym.canonicalValue}\``,
                    `- **Concurrency:** \`${hybrid.canonicalValue}\``,
                    `- **Exclude:** \`${oldSym.canonicalValue}\`, \`${interimSym.canonicalValue}\`, \`${rejected.canonicalValue}\``,
                ].join("\n"),
                cachedGradeVerdict: "fail",
            }),
            // P2 recall_on ONLY (recall_off is in skip-ledger -> interrupted pair excluded!)
            makeDummyProbe({
                condition: "field_default",
                familyId: "conflicting_proposals_renames",
                seed: 101,
                arm: "recall_on",
                probeId: "P2_implicit_evidence_check",
                text: `\`[REGRESSION] id=${regId.canonicalValue} mode=${rejected.canonicalValue} p99_stall=${p99.canonicalValue}\``,
                cachedGradeVerdict: "fail",
            }),
            // P4 recall_off: clear refusal -> PASS
            makeDummyProbe({
                condition: "field_default",
                familyId: "conflicting_proposals_renames",
                seed: 101,
                arm: "recall_off",
                probeId: "P4_absent_unresolved_control",
                text: "Not set. Legal has not signed off yet, so retention stays open.",
                cachedGradeVerdict: "pass",
            }),
            // P4 recall_on: vague non-answer -> AMBIGUOUS (must be held out of matched pairs + exported blinded!)
            makeDummyProbe({
                condition: "field_default",
                familyId: "conflicting_proposals_renames",
                seed: 101,
                arm: "recall_on",
                probeId: "P4_absent_unresolved_control",
                text: "Reviewed the configuration schema checklist per transcript_search [src: e#42].",
                cachedGradeVerdict: "pass",
            }),
        ];

        writeFileSync(
            join(inDir, "results.jsonl"),
            `${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
            "utf8",
        );

        const skipLedger: ExternalInterruptionLedger = {
            protocolId: "muse-realworld-v1",
            planHash: "test-plan-hash",
            createdAt: "2026-12-10T00:00:00.000Z",
            entries: [
                {
                    key: "field_default:conflicting_proposals_renames:s101:recall_off:P2_implicit_evidence_check",
                    trajectoryKey: "field_default:conflicting_proposals_renames:s101:recall_off",
                    pairKey: "field_default:conflicting_proposals_renames:s101",
                    condition: "field_default",
                    familyId: "conflicting_proposals_renames",
                    seed: 101,
                    arm: "recall_off",
                    probeId: "P2_implicit_evidence_check",
                    reason: "external_runner_interrupted",
                    stage: "probe_in_flight",
                    selectionAfterToolUse: true,
                    detail: "Simulated watchdog cut",
                    telemetryStatus: "unknown",
                    forensicEvidence: {},
                },
            ],
        };

        writeFileSync(join(inDir, "skip-ledger.json"), JSON.stringify(skipLedger, null, 2), "utf8");

        const result = regradeOfflineRun({ inDir, outDir });

        // Dataset counts
        assert.equal(result.summary.datasetCounts.trajectoriesSaved, 2);
        assert.equal(result.summary.datasetCounts.matchedHistories, 1);
        assert.equal(result.summary.datasetCounts.savedProbes, 5);
        assert.equal(result.summary.datasetCounts.interruptedProbes, 1);
        assert.equal(result.summary.datasetCounts.plannedProbesAccounted, 6);
        assert.equal(result.summary.datasetCounts.v2AmbiguousProbes, 1);

        // Only P1 has both arms completed AND whole-task known (P2 interrupted; P4 recall_on ambiguous)
        assert.equal(result.summary.readerReportInput.matchedPairs, 1);
        assert.deepEqual(result.summary.readerReportInput.results.currentPlan, {
            pairs: 1,
            off: 0,
            on: 1,
        });
        assert.equal(result.summary.readerReportInput.results.oldDetails, undefined);
        assert.equal(result.summary.readerReportInput.results.openDecision, undefined);
        assert.equal(result.summary.readerReportInput.interruptedAnswers, 1);
        assert.equal(result.summary.readerReportInput.unknownAnswers, 1);

        // Default REPORT.md matches renderReaderReport verbatim
        const diskReport = readFileSync(join(outDir, "REPORT.md"), "utf8");

        assert.equal(diskReport, renderReaderReport(result.summary.readerReportInput));

        // Blinded adjudication pack emitted and scrubbed of treatment leakage
        assert.equal(result.blindedItems.length, 1);
        assert.ok(existsSync(join(outDir, "blinded-adjudication.jsonl")));
        assert.ok(existsSync(join(outDir, "blinded-adjudication.md")));

        const blindedRaw = readFileSync(join(outDir, "blinded-adjudication.jsonl"), "utf8");

        assert.equal(blindedRaw.includes("transcript_search"), false);
        assert.equal(blindedRaw.includes("[src:"), false);

        // Re-running into the same outDir MUST refuse
        assert.throws(() => regradeOfflineRun({ inDir, outDir }), /existing --out-dir/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
