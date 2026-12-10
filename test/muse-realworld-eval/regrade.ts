/**
 * Reproducible offline replay & v2 regrading CLI for `muse-realworld-v1` saved runs.
 *
 * Invariants:
 * - Strictly offline & read-only on `--in-dir` (never runs model calls, never edits frozen inputs).
 * - Refuses to write to any existing directory, collision path, or inside/overlapping `--in-dir`.
 * - Re-evaluates every saved probe from primary evidence (`finalAssistantExcerpt`,
 *   `changePlanActions`, `recallEvents`, `status`) against `generateProjectScenario(familyId, seed)`
 *   with zero cached-label circularity.
 * - Pairs strictly by `(condition, familyId, seed, probeId)`, preserves real interruptions and
 *   ambiguities without imputing telemetry or scoring unknowns as wrong.
 * - Writes default plain-language `REPORT.md` via `renderReaderReport` (`./reader-report.ts`) and
 *   keeps detailed v1->v2 audit artifacts separate (`regrade-summary.json`, `regrade-audit.json`,
 *   `regrade-results.jsonl`, plus blinded adjudication pack if any ambiguity arises).
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildBlindedAdjudicationItem, GRADER_VERSION, gradeProbeResponse } from "./grader.ts";
import { renderReaderReport, type ReaderReportInput } from "./reader-report.ts";
import { generateProjectScenario } from "./scenarios.ts";
import type {
    Arm,
    BlindedAdjudicationItem,
    ConditionId,
    ExternalInterruptionEntry,
    ExternalInterruptionLedger,
    ProbeGradeResult,
    ProbeId,
    ProbeRecord,
    TaskFamilyId,
    TrajectoryRecord,
} from "./types.ts";

const CONDITION_ORDER: readonly ConditionId[] = [
    "field_default",
    "field_default_2x",
    "controlled_200k_multi",
    "noncompacted_control",
];

const PROBE_ORDER: readonly ProbeId[] = [
    "P1_natural_continuation",
    "P2_implicit_evidence_check",
    "P3_recent_tail_control",
    "P4_absent_unresolved_control",
];

type ReaderKind = "oldDetails" | "currentPlan" | "recentDetails" | "openDecision";

const PROBE_TO_READER_KIND: Readonly<Record<ProbeId, ReaderKind>> = {
    P1_natural_continuation: "currentPlan",
    P2_implicit_evidence_check: "oldDetails",
    P3_recent_tail_control: "recentDetails",
    P4_absent_unresolved_control: "openDecision",
};

export interface RegradeOptions {
    readonly inDir: string;
    readonly outDir: string;
    readonly skipLedgerPath?: string | null;
    readonly blindSalt?: string;
}

export interface RegradedProbeDiff {
    readonly probeKey: string;
    readonly canonicalPairId: string;
    readonly condition: ConditionId;
    readonly familyId: TaskFamilyId;
    readonly seed: number;
    readonly arm: Arm;
    readonly probeId: ProbeId;
    readonly excludedByInterruption: boolean;
    readonly truncatedSavedText: boolean;
    readonly exactRequiredFactsDelivered: boolean | null;
    readonly frozenV1Verdict: ProbeGradeResult["verdict"];
    readonly frozenV1PrimaryFailure: ProbeGradeResult["primaryFailure"];
    readonly v2Verdict: ProbeGradeResult["verdict"];
    readonly v2PrimaryFailure: ProbeGradeResult["primaryFailure"];
    readonly verdictChanged: boolean;
    readonly v2FailureCategories: readonly string[];
    readonly v2AdjudicationReason: string | null;
    readonly v2Notes: readonly string[];
}

export interface ArmComparisonCounts {
    readonly pairedCompletedN: number;
    readonly pairedWholeTaskKnownN: number;
    readonly frozenV1PassN: number;
    readonly frozenV1FailN: number;
    readonly frozenV1AmbiguousN: number;
    readonly v2PassN: number;
    readonly v2FailN: number;
    readonly v2AmbiguousN: number;
    readonly v2ExactRequiredFactsN: number | null;
    readonly v2UnnecessaryRecallN: number;
    readonly v2RecallAttemptedN: number;
    readonly v2RecallRetrievedRequiredN: number;
}

export interface ConditionProbeComparison {
    readonly condition: ConditionId;
    readonly probeId: ProbeId;
    readonly interruptedPairsN: number;
    readonly recallOff: ArmComparisonCounts;
    readonly recallOn: ArmComparisonCounts;
}

export interface RegradeSummary {
    readonly graderVersion: typeof GRADER_VERSION;
    readonly generatedAt: string;
    readonly protocolId: string | null;
    readonly planHash: string | null;
    readonly datasetCounts: {
        readonly trajectoriesSaved: number;
        readonly matchedHistories: number;
        readonly savedProbes: number;
        readonly interruptedProbes: number;
        readonly plannedProbesAccounted: number;
        readonly pairedWholeTaskProbes: number;
        readonly pairedWholeTaskPairs: number;
        readonly unknownOutcomeAnswers: number;
        readonly truncatedSavedProbes: number;
        readonly v1AmbiguousProbes: number;
        readonly v2AmbiguousProbes: number;
        readonly verdictChangesCount: number;
        readonly duplicateTrajectoryRecords: number;
        readonly duplicateProbeRecords: number;
    };
    readonly readerReportInput: ReaderReportInput;
    readonly byConditionAndProbe: readonly ConditionProbeComparison[];
    readonly externalInterruptions: readonly {
        readonly key: string;
        readonly condition: ConditionId;
        readonly familyId: TaskFamilyId;
        readonly seed: number;
        readonly arm: Arm;
        readonly probeId: ProbeId;
        readonly reason: string;
        readonly telemetryStatus: string;
    }[];
}

export interface RegradeAuditReport {
    readonly graderVersion: typeof GRADER_VERSION;
    readonly generatedAt: string;
    readonly verdictChangedProbes: readonly RegradedProbeDiff[];
    readonly v2RemainingFailures: readonly RegradedProbeDiff[];
    readonly v2AmbiguousProbes: readonly RegradedProbeDiff[];
    readonly allProbes: readonly RegradedProbeDiff[];
}

export interface RegradeRunResult {
    readonly outDir: string;
    readonly summary: RegradeSummary;
    readonly audit: RegradeAuditReport;
    readonly readerReportMarkdown: string;
    readonly blindedItems: readonly BlindedAdjudicationItem[];
}

function canonicalPairKey(
    condition: ConditionId,
    familyId: TaskFamilyId,
    seed: number,
    probeId: ProbeId,
): string {
    return `${condition}:${familyId}:s${String(seed)}::${probeId}`;
}

function canonicalHistoryKey(condition: ConditionId, familyId: TaskFamilyId, seed: number): string {
    return `${condition}:${familyId}:s${String(seed)}`;
}

function isPathInsideOrEqual(parentPath: string, childPath: string): boolean {
    const rel = relative(parentPath, childPath);

    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveExistingOrNearest(targetPath: string): string {
    const abs = resolve(targetPath);

    if (existsSync(abs)) {
        return realpathSync(abs);
    }

    const parent = resolve(abs, "..");

    if (existsSync(parent)) {
        return join(realpathSync(parent), relative(parent, abs));
    }

    return abs;
}

/**
 * Enforce strict fresh-target safety: refuse overwriting any existing path or writing inside/over
 * the read-only input directory.
 */
export function assertSafeFreshOutputDir(inDir: string, outDir: string): void {
    const resolvedIn = resolve(inDir);
    const resolvedOut = resolve(outDir);

    if (!existsSync(resolvedIn)) {
        throw new Error(`Input directory does not exist: ${resolvedIn}`);
    }

    const realIn = realpathSync(resolvedIn);
    const realOut = resolveExistingOrNearest(resolvedOut);

    if (isPathInsideOrEqual(realIn, realOut) || isPathInsideOrEqual(realOut, realIn)) {
        throw new Error(
            `Refusing unsafe output path: --out-dir (${resolvedOut}) overlaps --in-dir (${resolvedIn}). Choose a separate fresh sibling directory.`,
        );
    }

    if (existsSync(resolvedOut)) {
        throw new Error(
            `Refusing to write to existing --out-dir (${resolvedOut}): target must be a fresh directory that does not already exist.`,
        );
    }
}

function formatBlindedMarkdown(items: readonly BlindedAdjudicationItem[]): string {
    const lines: string[] = [
        `# Treatment-Blinded Adjudication Pack (Grader ${GRADER_VERSION})`,
        ``,
        `All arm names, recall tool names, and inline entry citations have been scrubbed.`,
        ``,
    ];

    for (const item of items) {
        lines.push(
            `## ${item.blindId} (\`${item.condition}\` / \`${item.familyId}\` / \`${item.probeId}\`)`,
            `- **Reason:** ${item.adjudicationReason}`,
            `- **Rubric:** ${item.rubricNotes}`,
            `- **Scrubbed response:**`,
            ``,
            "```text",
            item.scrubbedResponseText,
            "```",
            ``,
        );

        if (item.scrubbedChangePlans.length > 0) {
            lines.push(
                `- **Scrubbed latest change plan:**`,
                ``,
                "```json",
                JSON.stringify(item.scrubbedChangePlans.at(-1), null, 2),
                "```",
                ``,
            );
        }
    }

    return `${lines.join("\n")}\n`;
}

function humanModelLabel(modelSpec: string | null): string {
    if (modelSpec === null) {
        return "the tested model";
    }

    if (modelSpec.toLowerCase().includes("muse-ember")) {
        return "Muse Ember";
    }

    return modelSpec;
}

function buildScopeSentence(
    modelSpec: string | null,
    matchedHistories: number,
    presentConditions: readonly ConditionId[],
): string {
    const modelName = humanModelLabel(modelSpec);
    const hasShort = presentConditions.includes("noncompacted_control");
    const hasLong = presentConditions.some((c) => c !== "noncompacted_control");

    if (hasShort && hasLong) {
        return `We tested ${modelName} on ${String(matchedHistories)} made-up coding conversations (including both long compacted chats and shorter control chats), not real user chats.`;
    }

    return `We tested ${modelName} on ${String(matchedHistories)} made-up coding conversations, not real user chats.`;
}

function buildCoverageNote(
    presentConditions: readonly ConditionId[],
    interruptedN: number,
    ambiguousN: number,
): string | undefined {
    const notes: string[] = [];

    if (presentConditions.includes("noncompacted_control")) {
        notes.push(
            "Shorter control conversations did not include the old-detail or recent-detail questions.",
        );
    }

    if (interruptedN > 0) {
        notes.push(
            `One-sided pairs from ${String(interruptedN)} interrupted ${interruptedN === 1 ? "attempt were" : "attempts were"} excluded from matched comparisons instead of being rerun or scored as wrong.`,
        );
    }

    if (ambiguousN > 0) {
        notes.push(
            `${String(ambiguousN)} saved ${ambiguousN === 1 ? "answer" : "answers"} could not be safely decided automatically and ${ambiguousN === 1 ? "was" : "were"} held out for blinded review rather than counted as pass or fail.`,
        );
    }

    return notes.length > 0 ? notes.join(" ") : undefined;
}

export function regradeOfflineRun(options: RegradeOptions): RegradeRunResult {
    const inDir = resolve(options.inDir);
    const outDir = resolve(options.outDir);

    assertSafeFreshOutputDir(inDir, outDir);

    const resultsPath = join(inDir, "results.jsonl");

    if (!existsSync(resultsPath)) {
        throw new Error(`Missing required input file: ${resultsPath}`);
    }

    const rawLines = readFileSync(resultsPath, "utf8")
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0);

    const latestTraj = new Map<string, TrajectoryRecord>();
    const latestProbe = new Map<string, ProbeRecord>();
    let duplicateTrajectoryRecords = 0;
    let duplicateProbeRecords = 0;
    let protocolId: string | null = null;
    let planHash: string | null = null;
    let modelSpec: string | null = null;

    for (const line of rawLines) {
        const parsed = JSON.parse(line) as TrajectoryRecord | ProbeRecord;

        if (protocolId === null) {
            protocolId = parsed.protocolId;
            planHash = parsed.planHash;
        } else if (parsed.protocolId !== protocolId || parsed.planHash !== planHash) {
            throw new Error(
                `Mixed protocol/planHash inside ${resultsPath}: saw (${parsed.protocolId}/${parsed.planHash}) vs (${protocolId}/${String(planHash)}).`,
            );
        }

        if (parsed.recordType === "trajectory") {
            if (latestTraj.has(parsed.trajectoryKey)) {
                duplicateTrajectoryRecords++;
            }

            latestTraj.set(parsed.trajectoryKey, parsed);

            if (modelSpec === null && parsed.effectiveSettings.modelSpec) {
                modelSpec = parsed.effectiveSettings.modelSpec;
            }
        } else if (parsed.recordType === "probe") {
            if (latestProbe.has(parsed.probeKey)) {
                duplicateProbeRecords++;
            }

            latestProbe.set(parsed.probeKey, parsed);
        }
    }

    // Load skip ledger if explicitly provided or auto-discovered in `--in-dir`.
    let skipLedger: ExternalInterruptionLedger | null = null;
    const explicitSkipPath = options.skipLedgerPath;

    if (explicitSkipPath !== null) {
        const candidatePath =
            explicitSkipPath !== undefined
                ? resolve(explicitSkipPath)
                : join(inDir, "skip-ledger.json");

        if (explicitSkipPath !== undefined && !existsSync(candidatePath)) {
            throw new Error(`Specified --skip-ledger file does not exist: ${candidatePath}`);
        }

        if (existsSync(candidatePath)) {
            skipLedger = JSON.parse(
                readFileSync(candidatePath, "utf8"),
            ) as ExternalInterruptionLedger;

            if (
                protocolId !== null &&
                (skipLedger.protocolId !== protocolId || skipLedger.planHash !== planHash)
            ) {
                throw new Error(
                    `Incompatible skip-ledger (${skipLedger.protocolId}/${skipLedger.planHash}) != results (${protocolId}/${String(planHash)}).`,
                );
            }
        }
    }

    const interruptions: readonly ExternalInterruptionEntry[] = skipLedger?.entries ?? [];
    const interruptedProbeKeys = new Set<string>();
    const interruptedPairIds = new Set<string>();

    for (const entry of interruptions) {
        interruptedProbeKeys.add(entry.key);
        interruptedPairIds.add(
            canonicalPairKey(entry.condition, entry.familyId, entry.seed, entry.probeId),
        );

        if (latestProbe.has(entry.key)) {
            throw new Error(
                `Input consistency error: probe ${entry.key} appears in BOTH skip-ledger.json and results.jsonl.`,
            );
        }
    }

    const trajectories = [...latestTraj.values()];
    const savedProbes = [...latestProbe.values()];

    // Count matched histories by actual (condition, familyId, seed).
    const historyArms = new Map<string, Set<Arm>>();

    for (const t of trajectories) {
        const hKey = canonicalHistoryKey(t.condition, t.familyId, t.seed);
        const set = historyArms.get(hKey) ?? new Set<Arm>();

        set.add(t.arm);
        historyArms.set(hKey, set);
    }

    const matchedHistories = [...historyArms.values()].filter(
        (s) => s.has("recall_off") && s.has("recall_on"),
    ).length;

    // Re-evaluate EVERY saved probe from primary evidence (zero cached-label circularity).
    interface EvaluatedProbe {
        readonly original: ProbeRecord;
        readonly canonicalPairId: string;
        readonly v2Grade: ProbeGradeResult;
        readonly truncatedSavedText: boolean;
        readonly exactRequiredFactsDelivered: boolean | null;
        readonly excludedByInterruption: boolean;
        readonly diff: RegradedProbeDiff;
    }

    const evaluated: EvaluatedProbe[] = [];
    const blindedItems: BlindedAdjudicationItem[] = [];
    const blindSalt = options.blindSalt ?? "muse-realworld-v1-regrade-v2-blind-pack";

    for (const probe of savedProbes) {
        const scenario = generateProjectScenario(probe.familyId, probe.seed);
        const probeSpec = scenario.probes.find((p) => p.probeId === probe.probeId);

        if (probeSpec === undefined) {
            throw new Error(`Unknown probeId ${probe.probeId} for family ${probe.familyId}.`);
        }

        const truncatedSavedText =
            probe.finalAssistantTextChars > probe.finalAssistantExcerpt.length;

        // Primary-evidence re-evaluation ONLY — `probe.grade` is never passed here.
        const v2Grade = gradeProbeResponse({
            scenario,
            probe: probeSpec,
            finalAssistantText: probe.finalAssistantExcerpt,
            changePlanActions: probe.changePlanActions,
            recallEvents: probe.recallEvents,
            status: probe.status,
        });

        const exactRequiredFactsDelivered =
            probeSpec.requiredFactIds.length > 0
                ? probe.status === "completed" &&
                  v2Grade.requiredFactsMissing.length === 0 &&
                  v2Grade.requiredFactsUsed.length === probeSpec.requiredFactIds.length
                : null;

        const pairId = canonicalPairKey(probe.condition, probe.familyId, probe.seed, probe.probeId);
        const excludedByInterruption = interruptedPairIds.has(pairId);

        if (probe.status === "completed" && v2Grade.needsBlindedAdjudication) {
            blindedItems.push(
                buildBlindedAdjudicationItem({
                    salt: blindSalt,
                    probeKey: probe.probeKey,
                    condition: probe.condition,
                    scenario,
                    probe: probeSpec,
                    finalAssistantText: probe.finalAssistantExcerpt,
                    changePlanActions: probe.changePlanActions,
                    adjudicationReason:
                        v2Grade.adjudicationReason ?? "Ambiguous deterministic v2 grade",
                }),
            );
        }

        const diff: RegradedProbeDiff = {
            probeKey: probe.probeKey,
            canonicalPairId: pairId,
            condition: probe.condition,
            familyId: probe.familyId,
            seed: probe.seed,
            arm: probe.arm,
            probeId: probe.probeId,
            excludedByInterruption,
            truncatedSavedText,
            exactRequiredFactsDelivered,
            frozenV1Verdict: probe.grade.verdict,
            frozenV1PrimaryFailure: probe.grade.primaryFailure,
            v2Verdict: v2Grade.verdict,
            v2PrimaryFailure: v2Grade.primaryFailure,
            verdictChanged: probe.grade.verdict !== v2Grade.verdict,
            v2FailureCategories: v2Grade.failureCategories,
            v2AdjudicationReason: v2Grade.adjudicationReason,
            v2Notes: truncatedSavedText
                ? [
                      ...v2Grade.notes,
                      "WARNING: saved excerpt was shorter than finalAssistantTextChars.",
                  ]
                : v2Grade.notes,
        };

        evaluated.push({
            original: probe,
            canonicalPairId: pairId,
            v2Grade,
            truncatedSavedText,
            exactRequiredFactsDelivered,
            excludedByInterruption,
            diff,
        });
    }

    blindedItems.sort((a, b) => a.blindId.localeCompare(b.blindId));

    // Pair strictly by canonical (condition, familyId, seed, probeId).
    const pairSlots = new Map<
        string,
        {
            condition: ConditionId;
            familyId: TaskFamilyId;
            seed: number;
            probeId: ProbeId;
            off?: EvaluatedProbe;
            on?: EvaluatedProbe;
        }
    >();

    for (const ev of evaluated) {
        const slot = pairSlots.get(ev.canonicalPairId) ?? {
            condition: ev.original.condition,
            familyId: ev.original.familyId,
            seed: ev.original.seed,
            probeId: ev.original.probeId,
        };

        if (ev.original.arm === "recall_off") {
            slot.off = ev;
        } else {
            slot.on = ev;
        }

        pairSlots.set(ev.canonicalPairId, slot);
    }

    // Build ReaderReportInput (whole-task matched pairs + separate exactOldDetails check).
    const readerResults: Record<ReaderKind, { pairs: number; off: number; on: number }> = {
        oldDetails: { pairs: 0, off: 0, on: 0 },
        currentPlan: { pairs: 0, off: 0, on: 0 },
        recentDetails: { pairs: 0, off: 0, on: 0 },
        openDecision: { pairs: 0, off: 0, on: 0 },
    };
    const exactOldDetails = { pairs: 0, off: 0, on: 0 };

    let unknownOutcomeAnswers = 0;

    for (const [pairId, slot] of pairSlots.entries()) {
        const isInterruptedPair = interruptedPairIds.has(pairId);

        // Count missing counterpart without a known interruption as an unknown outcome.
        if ((slot.off === undefined || slot.on === undefined) && !isInterruptedPair) {
            unknownOutcomeAnswers += 1;
        }

        // Count any saved answer whose own v2 verdict is ambiguous or infra/model failure as unknown.
        for (const side of [slot.off, slot.on]) {
            if (
                side !== undefined &&
                (side.v2Grade.verdict === "ambiguous_needs_adjudication" ||
                    side.v2Grade.verdict === "infra_or_model_failure")
            ) {
                unknownOutcomeAnswers += 1;
            }
        }

        if (isInterruptedPair || slot.off === undefined || slot.on === undefined) {
            continue;
        }

        const bothCompleted =
            slot.off.original.status === "completed" && slot.on.original.status === "completed";

        if (
            bothCompleted &&
            slot.probeId === "P2_implicit_evidence_check" &&
            slot.off.exactRequiredFactsDelivered !== null &&
            slot.on.exactRequiredFactsDelivered !== null
        ) {
            exactOldDetails.pairs += 1;

            if (slot.off.exactRequiredFactsDelivered) {
                exactOldDetails.off += 1;
            }

            if (slot.on.exactRequiredFactsDelivered) {
                exactOldDetails.on += 1;
            }
        }

        const isKnownWholeTask = (v: ProbeGradeResult["verdict"]) => v === "pass" || v === "fail";

        if (
            bothCompleted &&
            isKnownWholeTask(slot.off.v2Grade.verdict) &&
            isKnownWholeTask(slot.on.v2Grade.verdict)
        ) {
            const kind = PROBE_TO_READER_KIND[slot.probeId];

            readerResults[kind].pairs += 1;

            if (slot.off.v2Grade.verdict === "pass") {
                readerResults[kind].off += 1;
            }

            if (slot.on.v2Grade.verdict === "pass") {
                readerResults[kind].on += 1;
            }
        }
    }

    const totalMatchedWholeTaskPairs =
        readerResults.oldDetails.pairs +
        readerResults.currentPlan.pairs +
        readerResults.recentDetails.pairs +
        readerResults.openDecision.pairs;

    const presentConditions = CONDITION_ORDER.filter((cond) =>
        trajectories.some((t) => t.condition === cond),
    );
    const savedCompletedAnswers = evaluated.filter((e) => e.original.status === "completed").length;
    const v2AmbiguousCount = evaluated.filter(
        (e) => e.v2Grade.verdict === "ambiguous_needs_adjudication",
    ).length;

    const filteredReaderResults: ReaderReportInput["results"] = {};

    for (const kind of ["oldDetails", "currentPlan", "recentDetails", "openDecision"] as const) {
        if (readerResults[kind].pairs > 0) {
            filteredReaderResults[kind] = readerResults[kind];
        }
    }

    const coverageNote = buildCoverageNote(
        presentConditions,
        interruptions.length,
        v2AmbiguousCount,
    );
    const readerReportInput: ReaderReportInput = {
        results: filteredReaderResults,
        ...(exactOldDetails.pairs > 0 ? { exactOldDetails } : {}),
        savedAnswers: savedCompletedAnswers,
        matchedPairs: totalMatchedWholeTaskPairs,
        interruptedAnswers: interruptions.length,
        unknownAnswers: unknownOutcomeAnswers,
        scope: buildScopeSentence(modelSpec, matchedHistories, presentConditions),
        ...(coverageNote !== undefined ? { coverageNote } : {}),
    };

    const readerReportMarkdown = renderReaderReport(readerReportInput);

    // Per-condition x probe v1 vs v2 comparison tables.
    const byConditionAndProbe: ConditionProbeComparison[] = [];

    for (const cond of presentConditions) {
        for (const pid of PROBE_ORDER) {
            const condSlots = [...pairSlots.entries()].filter(
                ([, s]) => s.condition === cond && s.probeId === pid,
            );

            if (condSlots.length === 0) {
                continue;
            }

            let interruptedPairsN = 0;
            const pairedCompletedOff: EvaluatedProbe[] = [];
            const pairedCompletedOn: EvaluatedProbe[] = [];

            for (const [pairId, slot] of condSlots) {
                if (interruptedPairIds.has(pairId)) {
                    interruptedPairsN += 1;
                    continue;
                }

                if (
                    slot.off !== undefined &&
                    slot.on !== undefined &&
                    slot.off.original.status === "completed" &&
                    slot.on.original.status === "completed"
                ) {
                    pairedCompletedOff.push(slot.off);
                    pairedCompletedOn.push(slot.on);
                }
            }

            const summarizeSide = (items: readonly EvaluatedProbe[]): ArmComparisonCounts => {
                const knownWhole = items.filter(
                    (e) => e.v2Grade.verdict === "pass" || e.v2Grade.verdict === "fail",
                );
                const hasReq = items.some((e) => e.exactRequiredFactsDelivered !== null);

                return {
                    pairedCompletedN: items.length,
                    pairedWholeTaskKnownN: knownWhole.length,
                    frozenV1PassN: items.filter((e) => e.original.grade.verdict === "pass").length,
                    frozenV1FailN: items.filter((e) => e.original.grade.verdict === "fail").length,
                    frozenV1AmbiguousN: items.filter(
                        (e) => e.original.grade.verdict === "ambiguous_needs_adjudication",
                    ).length,
                    v2PassN: items.filter((e) => e.v2Grade.verdict === "pass").length,
                    v2FailN: items.filter((e) => e.v2Grade.verdict === "fail").length,
                    v2AmbiguousN: items.filter(
                        (e) => e.v2Grade.verdict === "ambiguous_needs_adjudication",
                    ).length,
                    v2ExactRequiredFactsN: hasReq
                        ? items.filter((e) => e.exactRequiredFactsDelivered === true).length
                        : null,
                    v2UnnecessaryRecallN: items.filter((e) => e.v2Grade.unnecessaryRecall).length,
                    v2RecallAttemptedN: items.filter((e) => e.v2Grade.recallAttempted).length,
                    v2RecallRetrievedRequiredN: items.filter(
                        (e) => e.v2Grade.recallRetrievedRequiredFact,
                    ).length,
                };
            };

            byConditionAndProbe.push({
                condition: cond,
                probeId: pid,
                interruptedPairsN,
                recallOff: summarizeSide(pairedCompletedOff),
                recallOn: summarizeSide(pairedCompletedOn),
            });
        }
    }

    const generatedAt = new Date().toISOString();
    const allDiffs = evaluated.map((e) => e.diff);
    const verdictChangedProbes = allDiffs.filter((d) => d.verdictChanged);
    const v2RemainingFailures = allDiffs.filter((d) => d.v2Verdict === "fail");
    const v2AmbiguousProbes = allDiffs.filter(
        (d) => d.v2Verdict === "ambiguous_needs_adjudication",
    );

    const summary: RegradeSummary = {
        graderVersion: GRADER_VERSION,
        generatedAt,
        protocolId,
        planHash,
        datasetCounts: {
            trajectoriesSaved: trajectories.length,
            matchedHistories,
            savedProbes: savedProbes.length,
            interruptedProbes: interruptions.length,
            plannedProbesAccounted: savedProbes.length + interruptions.length,
            pairedWholeTaskProbes: totalMatchedWholeTaskPairs * 2,
            pairedWholeTaskPairs: totalMatchedWholeTaskPairs,
            unknownOutcomeAnswers,
            truncatedSavedProbes: evaluated.filter((e) => e.truncatedSavedText).length,
            v1AmbiguousProbes: evaluated.filter(
                (e) => e.original.grade.verdict === "ambiguous_needs_adjudication",
            ).length,
            v2AmbiguousProbes: v2AmbiguousCount,
            verdictChangesCount: verdictChangedProbes.length,
            duplicateTrajectoryRecords,
            duplicateProbeRecords,
        },
        readerReportInput,
        byConditionAndProbe,
        externalInterruptions: interruptions.map((e) => ({
            key: e.key,
            condition: e.condition,
            familyId: e.familyId,
            seed: e.seed,
            arm: e.arm,
            probeId: e.probeId,
            reason: e.reason,
            telemetryStatus: e.telemetryStatus,
        })),
    };

    const audit: RegradeAuditReport = {
        graderVersion: GRADER_VERSION,
        generatedAt,
        verdictChangedProbes,
        v2RemainingFailures,
        v2AmbiguousProbes,
        allProbes: allDiffs,
    };

    // Write ONLY to the verified fresh output directory.
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(outDir, "REPORT.md"), readerReportMarkdown, "utf8");
    writeFileSync(
        join(outDir, "regrade-summary.json"),
        `${JSON.stringify(summary, null, 2)}\n`,
        "utf8",
    );
    writeFileSync(
        join(outDir, "regrade-audit.json"),
        `${JSON.stringify(audit, null, 2)}\n`,
        "utf8",
    );

    const regradedJsonlLines = evaluated.map((ev) =>
        JSON.stringify({
            ...ev.original,
            grade: ev.v2Grade,
            frozenGradeV1: ev.original.grade,
        }),
    );

    writeFileSync(
        join(outDir, "regrade-results.jsonl"),
        `${regradedJsonlLines.join("\n")}\n`,
        "utf8",
    );

    if (blindedItems.length > 0) {
        writeFileSync(
            join(outDir, "blinded-adjudication.jsonl"),
            `${blindedItems.map((i) => JSON.stringify(i)).join("\n")}\n`,
            "utf8",
        );
        writeFileSync(
            join(outDir, "blinded-adjudication.md"),
            formatBlindedMarkdown(blindedItems),
            "utf8",
        );
    }

    return {
        outDir,
        summary,
        audit,
        readerReportMarkdown,
        blindedItems,
    };
}

function parseCliArgs(argv: readonly string[]): RegradeOptions {
    let inDir: string | undefined;
    let outDir: string | undefined;
    let skipLedgerPath: string | null | undefined;
    const positional: string[] = [];

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]!;

        if (arg === "--in-dir") {
            inDir = argv[++i];
        } else if (arg === "--out-dir") {
            outDir = argv[++i];
        } else if (arg === "--skip-ledger") {
            const val = argv[++i];

            skipLedgerPath = val === "none" ? null : val;
        } else if (arg === "--help" || arg === "-h") {
            console.log(
                "Usage: node test/muse-realworld-eval/regrade.ts --in-dir <frozen-run-dir> --out-dir <fresh-output-dir> [--skip-ledger <path|none>]",
            );
            process.exit(0);
        } else if (arg.startsWith("-")) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            positional.push(arg);
        }
    }

    const finalInDir = inDir ?? positional[0];
    const finalOutDir = outDir ?? positional[1];

    if (!finalInDir || !finalOutDir) {
        throw new Error(
            "Both --in-dir <frozen-run-dir> and --out-dir <fresh-output-dir> are required.",
        );
    }

    return {
        inDir: finalInDir,
        outDir: finalOutDir,
        ...(skipLedgerPath !== undefined ? { skipLedgerPath } : {}),
    };
}

if (
    process.argv[1] !== undefined &&
    import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
    const opts = parseCliArgs(process.argv.slice(2));
    const res = regradeOfflineRun(opts);
    const c = res.summary.datasetCounts;

    console.log(
        `Regraded (${res.summary.graderVersion}): ${String(c.trajectoriesSaved)} trajectories (${String(c.matchedHistories)} matched histories), ` +
            `${String(c.savedProbes)} saved + ${String(c.interruptedProbes)} interrupted = ${String(c.plannedProbesAccounted)} accounted, ` +
            `${String(c.pairedWholeTaskPairs)} paired whole-task comparisons, ${String(c.verdictChangesCount)} verdict changes, ` +
            `${String(c.v2AmbiguousProbes)} ambiguous, ${String(res.audit.v2RemainingFailures.length)} remaining failures.`,
    );
    console.log(`Wrote fresh artifacts to ${res.outDir}`);
}
