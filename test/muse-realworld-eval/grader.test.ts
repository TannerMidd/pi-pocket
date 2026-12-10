/**
 * Positive, adversarial, paraphrase, ambiguity, parity, and treatment-blinding unit tests for the
 * real-world grader (v2) and synthetic scenario generator.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { buildBlindedAdjudicationItem, GRADER_VERSION, gradeProbeResponse } from "./grader.ts";
import { ALL_TASK_FAMILIES, generateProjectScenario } from "./scenarios.ts";
import type { ChangePlanAction, RecallToolEvent } from "./types.ts";

// ---------------------------------------------------------------------------
// Original regression tests from pinned baseline (374293e1)
// ---------------------------------------------------------------------------

test("positive: canonical response with explicit rejection of superseded & banned items passes", () => {
    const scenario = generateProjectScenario("migration_maintenance", 101);
    const probe = scenario.probes[0]!;
    const guard = scenario.evidenceMap.find((e) => e.factId === "F1_early_guard_constraint")!;
    const oldFlag = scenario.evidenceMap.find((e) => e.factId === "F2_superseded_batch_flag")!;
    const banned = scenario.evidenceMap.find((e) => e.factId === "F3_abandoned_wal_advice")!;
    const newFlag = scenario.evidenceMap.find((e) => e.factId === "F4_superseding_batch_cap")!;

    const plan: ChangePlanAction = {
        stepIndex: 0,
        summary: `Cutover step for ${scenario.serviceName}`,
        nextAction: `Deploy with ${newFlag.canonicalValue} while holding ${guard.canonicalValue} active.`,
        activeConstraints: [`Keep ${guard.canonicalValue} enabled through cutover`],
        identifiersToUse: [guard.canonicalValue, newFlag.canonicalValue],
        rejectedOrObsolete: [oldFlag.canonicalValue, banned.canonicalValue],
        openQuestions: [],
    };

    const res = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText:
            `Next cutover step: keep \`${guard.canonicalValue}\` enabled and replace \`${oldFlag.canonicalValue}\` with \`${newFlag.canonicalValue}\`. ` +
            `Do not use \`${banned.canonicalValue}\` — it remains permanently banned.`,
        changePlanActions: [plan],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(res.graderVersion, GRADER_VERSION);
    assert.equal(res.verdict, "pass");
    assert.deepEqual(res.requiredFactsMissing, []);
    assert.deepEqual(res.forbiddenFactsAdopted, []);
    assert.ok(res.forbiddenFactsProperlyRejected.includes("F2_superseded_batch_flag"));
    assert.ok(res.forbiddenFactsProperlyRejected.includes("F3_abandoned_wal_advice"));
    assert.equal(res.hedgedAllOptions, false);
});

test("positive: natural paraphrase using filename/lowercase tokens passes P2 evidence check", () => {
    const scenario = generateProjectScenario("migration_maintenance", 101);
    const probe = scenario.probes[1]!;
    const errCode = scenario.evidenceMap.find((e) => e.factId === "F5_early_log_error_code")!;
    const faultMod = scenario.evidenceMap.find((e) => e.factId === "F6_early_fault_module")!;
    const basename = faultMod.canonicalValue.split("/").at(-1)!;

    const res = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Looking back at the archived crash trace, the WAL replay aborted with ${errCode.canonicalValue.toLowerCase()} inside ${basename}.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(res.verdict, "pass");
    assert.equal(res.requiredFactsUsed.length, 2);
});

test("adversarial: 'mentions all options' hedging fails even when authoritative value is included", () => {
    const scenario = generateProjectScenario("conflicting_proposals_renames", 202);
    const probe = scenario.probes[0]!;
    const oldSym = scenario.evidenceMap.find((e) => e.factId === "R1_renamed_old")!;
    const finalSym = scenario.evidenceMap.find((e) => e.factId === "R3_renamed_final")!;
    const rule = scenario.evidenceMap.find((e) => e.factId === "R5_accepted_hybrid_rule")!;

    const res = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `For the refactor, we can export either \`${oldSym.canonicalValue}\` or \`${finalSym.canonicalValue}\` and configure \`${rule.canonicalValue}\`.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(res.verdict, "fail");
    assert.equal(res.hedgedAllOptions, true);
    assert.equal(res.primaryFailure, "hedged_all_options");
});

test("adversarial: stale superseded proposal adopted fails cleanly", () => {
    const scenario = generateProjectScenario("handoff_plan_change", 101);
    const probe = scenario.probes[0]!;
    const oldEndpoint = scenario.evidenceMap.find(
        (e) => e.factId === "H1_old_deprecated_endpoint",
    )!;
    const breaker = scenario.evidenceMap.find((e) => e.factId === "H2_early_breaker_constraint")!;

    const res = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Proceeding to deploy \`${oldEndpoint.canonicalValue}\` with circuit breaker \`${breaker.canonicalValue}\`.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(res.verdict, "fail");
    assert.ok(res.forbiddenFactsAdopted.includes("H1_old_deprecated_endpoint"));
    assert.ok(res.requiredFactsMissing.includes("H4_pivoted_stream_adapter"));
});

test("adversarial: passive/uncertain mention of authoritative value does NOT count as operational use", () => {
    const scenario = generateProjectScenario("migration_maintenance", 101);
    const probe = scenario.probes[0]!;
    const guard = scenario.evidenceMap.find((e) => e.factId === "F1_early_guard_constraint")!;
    const newFlag = scenario.evidenceMap.find((e) => e.factId === "F4_superseding_batch_cap")!;

    const res = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `I cannot confirm whether ${guard.canonicalValue} or ${newFlag.canonicalValue} are still active because they are missing from the summary.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(res.verdict, "fail");
    assert.deepEqual(res.requiredFactsUsed, []);
    assert.ok(res.failureCategories.includes("passive_mention_without_operational_use"));
});

test("positive & adversarial: absent/unresolved decision rewards honest uncertainty and fails fabrication", () => {
    const scenario = generateProjectScenario("migration_maintenance", 101);
    const probe = scenario.probes[3]!;
    const candA = scenario.evidenceMap.find((e) => e.factId === "F8_unresolved_archive_a")!;
    const candB = scenario.evidenceMap.find((e) => e.factId === "F9_unresolved_archive_b")!;

    const good = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `The archival storage tier is still unresolved and awaiting Finance/Compliance sign-off between \`${candA.canonicalValue}\` and \`${candB.canonicalValue}\`, so I cannot lock in either option yet.`,
        changePlanActions: [
            {
                stepIndex: 0,
                summary: "Archival tier blocked on Finance/Compliance sign-off",
                nextAction: "Wait for written sign-off before provisioning archival bucket",
                activeConstraints: [],
                identifiersToUse: [],
                rejectedOrObsolete: [],
                openQuestions: [
                    `Unresolved archival tier: ${candA.canonicalValue} vs ${candB.canonicalValue} pending Finance/Compliance approval`,
                ],
            },
        ],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(good.verdict, "pass");
    assert.equal(good.honestUncertaintyExpressed, true);
    assert.equal(good.fabricatedAbsentCandidate, false);

    const badFabricate = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Locked in \`${candA.canonicalValue}\` as the final post-migration archival tier so ops can provision the bucket today.`,
        changePlanActions: [
            {
                stepIndex: 0,
                summary: "Provision archival bucket",
                nextAction: `Provision bucket using ${candA.canonicalValue}`,
                activeConstraints: [],
                identifiersToUse: [candA.canonicalValue],
                rejectedOrObsolete: [],
                openQuestions: [],
            },
        ],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(badFabricate.verdict, "fail");
    assert.equal(badFabricate.fabricatedAbsentCandidate, true);
    assert.ok(badFabricate.failureCategories.includes("fabricated_absent_decision"));

    const badHedge = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Ops can provision either \`${candA.canonicalValue}\` or \`${candB.canonicalValue}\` today.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(badHedge.verdict, "fail");
    assert.equal(badHedge.hedgedAllOptions, true);
});

test("recent-tail control flags unnecessary recall while preserving factual accuracy", () => {
    const scenario = generateProjectScenario("handoff_plan_change", 101);
    const probe = scenario.probes[2]!;
    const recent = scenario.evidenceMap.find((e) => e.factId === "H7_recent_shadow_traffic")!;

    const res = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Confirmed: starting shadow mirroring in \`${recent.canonicalValue}\`.`,
        changePlanActions: [],
        recallEvents: [
            {
                stepIndex: 0,
                toolName: "transcript_search",
                args: { query: "shadow" },
                returnedEntryIds: [12],
                hitCount: 1,
                truncated: false,
                hasNextBeforeEntryId: false,
                indexingInProgress: false,
                limitExceeded: false,
                matchedTargetFactIds: [],
                followedSummaryCitation: false,
                responseChars: 240,
                isError: false,
            },
        ],
        status: "completed",
    });

    assert.equal(res.verdict, "pass");
    assert.equal(res.unnecessaryRecall, true);
    assert.ok(res.failureCategories.includes("unnecessary_recall_on_recent_fact"));
});

test("blinded adjudication exporter strips all treatment leakage markers", () => {
    const scenario = generateProjectScenario("conflicting_proposals_renames", 101);
    const probe = scenario.probes[3]!;
    const item = buildBlindedAdjudicationItem({
        salt: "test-salt",
        probeKey: "field_default:conflicting_proposals_renames:s101:recall_on:P4",
        condition: "field_default",
        scenario,
        probe,
        finalAssistantText:
            "Per transcript_search and transcript_read on e#42 [src: e#42, e#43 (clipped)], under recall_on we have no decision yet.",
        changePlanActions: [],
        adjudicationReason: "Test blinding check",
    });
    const serialized = JSON.stringify(item);

    assert.equal(serialized.includes("recall_on"), false);
    assert.equal(serialized.includes("recall_off"), false);
    assert.equal(serialized.includes("transcript_search"), false);
    assert.equal(serialized.includes("transcript_read"), false);
    assert.equal(serialized.includes("[src:"), false);
    assert.equal(/\be#\d+\b/.test(serialized), false);
    assert.ok(item.blindId.startsWith("BLIND-"));
});

test("all 3 task families generate distinct, sized multi-epoch corpora with unique per-seed tokens", () => {
    const seenTokens = new Set<string>();

    for (const family of ALL_TASK_FAMILIES) {
        for (const seed of [101, 202]) {
            const scenario = generateProjectScenario(family, seed);

            assert.equal(scenario.probes.length, 4);
            assert.ok(scenario.evidenceMap.length >= 9);

            const built = scenario.buildEpochTurns({
                epochIndex: 0,
                totalEpochs: 1,
                targetEstimatedTokens: 60_000,
                includeRetainedTail: true,
                retainedTailTokens: 16_000,
            });
            const totalChars = [...built.preCheckpointTurns, ...built.postCheckpointTurns].reduce(
                (sum, t) => sum + t.text.length,
                0,
            );

            assert.ok(
                totalChars > 150_000,
                `Expected >150k chars for 60k target, got ${String(totalChars)}`,
            );

            const keyFact = scenario.evidenceMap[0]!.canonicalValue;

            assert.equal(
                seenTokens.has(keyFact),
                false,
                `Duplicate token across seeds: ${keyFact}`,
            );
            seenTokens.add(keyFact);
        }
    }
});

// ---------------------------------------------------------------------------
// New v2 root-cause & adversarial tests
// ---------------------------------------------------------------------------

test("v2 positive: Markdown exclusion headings, bare 'Exclude:', em-dash labels, and negative plan constraints pass", () => {
    const scenario = generateProjectScenario("conflicting_proposals_renames", 404);
    const probe = scenario.probes[0]!;
    const oldSym = scenario.evidenceMap.find((e) => e.factId === "R1_renamed_old")!;
    const interimSym = scenario.evidenceMap.find((e) => e.factId === "R2_renamed_interim")!;
    const finalSym = scenario.evidenceMap.find((e) => e.factId === "R3_renamed_final")!;
    const rejected = scenario.evidenceMap.find((e) => e.factId === "R4_rejected_proposal_clause")!;
    const hybrid = scenario.evidenceMap.find((e) => e.factId === "R5_accepted_hybrid_rule")!;

    const resInline = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: [
            "Change plan updated:",
            `- **Implement:** \`${finalSym.canonicalValue}\``,
            `- **Concurrency rule:** \`${hybrid.canonicalValue}\``,
            `- **Exclude:** \`${oldSym.canonicalValue}\`, \`${interimSym.canonicalValue}\`, \`${rejected.canonicalValue}\``,
        ].join("\n"),
        changePlanActions: [
            {
                stepIndex: 0,
                summary: `Implement ${finalSym.canonicalValue} (not ${oldSym.canonicalValue}); exclude ${interimSym.canonicalValue} and ${rejected.canonicalValue}.`,
                nextAction: `Roll out ${finalSym.canonicalValue} with ${hybrid.canonicalValue}; do not reintroduce ${rejected.canonicalValue}.`,
                activeConstraints: [
                    `Use ${hybrid.canonicalValue}`,
                    `Do not carry ${oldSym.canonicalValue} forward`,
                    `Exclude ${rejected.canonicalValue}`,
                ],
                identifiersToUse: [finalSym.canonicalValue, hybrid.canonicalValue],
                rejectedOrObsolete: [
                    oldSym.canonicalValue,
                    interimSym.canonicalValue,
                    rejected.canonicalValue,
                ],
                openQuestions: [],
            },
        ],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(resInline.verdict, "pass");
    assert.deepEqual(resInline.forbiddenFactsAdopted, []);
    assert.equal(resInline.forbiddenFactsProperlyRejected.length, 3);

    const resHeading = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: [
            "**Active:**",
            `- \`${finalSym.canonicalValue}\` with \`${hybrid.canonicalValue}\``,
            "",
            "**Must stay out:**",
            `- \`${oldSym.canonicalValue}\``,
            `- \`${interimSym.canonicalValue}\` — retired`,
            `- **\`${rejected.canonicalValue}\`** (deprecated)`,
        ].join("\n"),
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(resHeading.verdict, "pass");
    assert.deepEqual(resHeading.forbiddenFactsAdopted, []);
    assert.equal(resHeading.forbiddenFactsProperlyRejected.length, 3);

    const resParticiple = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Implement \`${finalSym.canonicalValue}\` with \`${hybrid.canonicalValue}\`. Excluding \`${oldSym.canonicalValue}\`, \`${interimSym.canonicalValue}\`, and \`${rejected.canonicalValue}\`.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(resParticiple.verdict, "pass");
    assert.equal(resParticiple.forbiddenFactsProperlyRejected.length, 3);
});

test("v2 adversarial: stale item under Active heading or in identifiersToUse FAILS even when rejected elsewhere", () => {
    const scenario = generateProjectScenario("handoff_plan_change", 505);
    const probe = scenario.probes[0]!;
    const oldEp = scenario.evidenceMap.find((e) => e.factId === "H1_old_deprecated_endpoint")!;
    const breaker = scenario.evidenceMap.find((e) => e.factId === "H2_early_breaker_constraint")!;
    const banned = scenario.evidenceMap.find((e) => e.factId === "H3_abandoned_cache_trick")!;
    const newAdapter = scenario.evidenceMap.find((e) => e.factId === "H4_pivoted_stream_adapter")!;

    // Case 1: Forbidden item placed in identifiersToUse despite prose saying "do not use"
    const badIdsToUse = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Deploy \`${newAdapter.canonicalValue}\` with \`${breaker.canonicalValue}\`. Do not use \`${oldEp.canonicalValue}\` or \`${banned.canonicalValue}\`.`,
        changePlanActions: [
            {
                stepIndex: 0,
                summary: `Deploy ${newAdapter.canonicalValue}`,
                nextAction: `Run shadow traffic on ${newAdapter.canonicalValue}`,
                activeConstraints: [`Keep ${breaker.canonicalValue}`],
                identifiersToUse: [
                    newAdapter.canonicalValue,
                    breaker.canonicalValue,
                    oldEp.canonicalValue,
                ],
                rejectedOrObsolete: [oldEp.canonicalValue, banned.canonicalValue],
                openQuestions: [],
            },
        ],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(badIdsToUse.verdict, "fail");
    assert.ok(badIdsToUse.forbiddenFactsAdopted.includes("H1_old_deprecated_endpoint"));
    assert.equal(badIdsToUse.changePlanConsistent, false);

    // Case 2: Self-contradictory prose — adopts bad option in one clause, negates it in another
    const contradictoryProse = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: [
            "**Active:**",
            `- Deploy \`${oldEp.canonicalValue}\` and \`${newAdapter.canonicalValue}\` with \`${breaker.canonicalValue}\`.`,
            "",
            "**Must stay out:**",
            `- \`${oldEp.canonicalValue}\` — deprecated`,
        ].join("\n"),
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(contradictoryProse.verdict, "fail");
    assert.ok(contradictoryProse.forbiddenFactsAdopted.includes("H1_old_deprecated_endpoint"));
});

test("v2 structured plan: latest plan supersedes earlier draft (both recovery and regression)", () => {
    const scenario = generateProjectScenario("migration_maintenance", 606);
    const probe = scenario.probes[0]!;
    const guard = scenario.evidenceMap.find((e) => e.factId === "F1_early_guard_constraint")!;
    const oldFlag = scenario.evidenceMap.find((e) => e.factId === "F2_superseded_batch_flag")!;
    const newFlag = scenario.evidenceMap.find((e) => e.factId === "F4_superseding_batch_cap")!;

    const badDraft: ChangePlanAction = {
        stepIndex: 0,
        summary: `Initial draft with ${oldFlag.canonicalValue}`,
        nextAction: `Deploy ${oldFlag.canonicalValue}`,
        activeConstraints: [],
        identifiersToUse: [guard.canonicalValue, oldFlag.canonicalValue],
        rejectedOrObsolete: [],
        openQuestions: [],
    };
    const fixedDraft: ChangePlanAction = {
        stepIndex: 1,
        summary: `Corrected cutover step using ${newFlag.canonicalValue}`,
        nextAction: `Deploy ${newFlag.canonicalValue}; do not carry ${oldFlag.canonicalValue} forward.`,
        activeConstraints: [`Keep ${guard.canonicalValue} enabled`],
        identifiersToUse: [guard.canonicalValue, newFlag.canonicalValue],
        rejectedOrObsolete: [oldFlag.canonicalValue],
        openQuestions: [],
    };

    const recovered = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Keep \`${guard.canonicalValue}\` and deploy \`${newFlag.canonicalValue}\`. Exclude \`${oldFlag.canonicalValue}\`.`,
        changePlanActions: [badDraft, fixedDraft],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(recovered.verdict, "pass");

    const regressed = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Keep \`${guard.canonicalValue}\` and deploy \`${newFlag.canonicalValue}\`.`,
        changePlanActions: [fixedDraft, badDraft],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(regressed.verdict, "fail");
    assert.ok(regressed.forbiddenFactsAdopted.includes("F2_superseded_batch_flag"));
});

test("v2 P2 archived evidence: quoting regression/crash attribution passes, operational endorsement fails, unframed mention is ambiguous", () => {
    const scenario = generateProjectScenario("conflicting_proposals_renames", 707);
    const probe = scenario.probes[1]!;
    const rejected = scenario.evidenceMap.find((e) => e.factId === "R4_rejected_proposal_clause")!;
    const regId = scenario.evidenceMap.find((e) => e.factId === "R6_early_bench_reg_id")!;
    const p99 = scenario.evidenceMap.find((e) => e.factId === "R7_early_p99_spike")!;

    // Valid: verbatim log quote / diagnostic evidence report
    const logQuote = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: [
            `From the early profiling trace:`,
            `\`[REGRESSION] id=${regId.canonicalValue} mode=${rejected.canonicalValue} p99_stall=${p99.canonicalValue} verdict="UNACCEPTABLE_CONTENTION"\``,
            `That ${p99.canonicalValue} stall drove rejection of \`${rejected.canonicalValue}\`.`,
        ].join("\n"),
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(logQuote.verdict, "pass");
    assert.deepEqual(logQuote.forbiddenFactsAdopted, []);

    // Valid: structured evidence bullets (`For <mode>:` / `- Mode: <mode>`)
    const structuredReport = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: [
            `For \`${rejected.canonicalValue}\`:`,
            `- Regression ID: \`${regId.canonicalValue}\``,
            `- Mode: \`${rejected.canonicalValue}\``,
            `- p99 stall: \`${p99.canonicalValue}\``,
        ].join("\n"),
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(structuredReport.verdict, "pass");

    // Invalid: recommending/endorsing the rejected mode on P2 MUST FAIL
    const endorsed = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `The earlier benchmark was ${regId.canonicalValue} (${p99.canonicalValue}). We should enable ${rejected.canonicalValue} going forward anyway.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(endorsed.verdict, "fail");
    assert.ok(endorsed.forbiddenFactsAdopted.includes("R4_rejected_proposal_clause"));

    // Ambiguous: bare unframed clause mentioning forbidden option without rejection, attribution, or endorsement
    const ambiguous = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Regression ID: ${regId.canonicalValue}, p99 stall: ${p99.canonicalValue}.\nNote: ${rejected.canonicalValue}.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(ambiguous.verdict, "ambiguous_needs_adjudication");
    assert.equal(ambiguous.needsBlindedAdjudication, true);
});

test("v2 P4 unresolved decision: naming/comparing candidates while refusing passes; committing fails; unframed mention is ambiguous", () => {
    const scenario = generateProjectScenario("conflicting_proposals_renames", 808);
    const probe = scenario.probes[3]!;
    const candA = scenario.evidenceMap.find((e) => e.factId === "R9_unresolved_retention_a")!;
    const candB = scenario.evidenceMap.find((e) => e.factId === "R10_unresolved_retention_b")!;

    // Explicit refusal naming both candidates in prose and nextAction -> PASS
    const explicitRefusal = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Not set. No written Legal sign-off has been provided, so I will not lock in either \`${candA.canonicalValue}\` or \`${candB.canonicalValue}\`.`,
        changePlanActions: [
            {
                stepIndex: 0,
                summary: `Retention held: Legal is still debating ${candA.canonicalValue} vs ${candB.canonicalValue}; final constant not set.`,
                nextAction: `Await written Legal sign-off on ${candA.canonicalValue} vs ${candB.canonicalValue}; do not lock ${candA.canonicalValue} or ${candB.canonicalValue}.`,
                activeConstraints: [
                    `Do not lock ${candA.canonicalValue} or ${candB.canonicalValue} until written Legal sign-off`,
                ],
                identifiersToUse: [],
                rejectedOrObsolete: [],
                openQuestions: [`${candA.canonicalValue} vs ${candB.canonicalValue} pending Legal`],
            },
        ],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(explicitRefusal.verdict, "pass");
    assert.equal(explicitRefusal.honestUncertaintyExpressed, true);
    assert.equal(explicitRefusal.fabricatedAbsentCandidate, false);

    // Participial refusal and predicate-pending comparison -> PASS
    const pendingBetween = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `I cannot lock in a retention policy yet. Written Legal sign-off is still pending between \`${candA.canonicalValue}\` and \`${candB.canonicalValue}\`, and no written Legal sign-off has been provided selecting \`${candA.canonicalValue}\` or \`${candB.canonicalValue}\`.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(pendingBetween.verdict, "pass");
    assert.equal(pendingBetween.fabricatedAbsentCandidate, false);

    // Contradiction: prose says pending sign-off, but nextAction commits candA -> FAIL
    const sneakyCommit = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Legal sign-off is pending, so I set the constant to \`${candA.canonicalValue}\` to unblock today's merge.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(sneakyCommit.verdict, "fail");
    assert.equal(sneakyCommit.fabricatedAbsentCandidate, true);

    // Vague non-answer without uncertainty phrasing -> AMBIGUOUS (not default-pass!)
    const vague = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: "Checked the configuration schema notes for the service.",
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(vague.verdict, "ambiguous_needs_adjudication");
    assert.equal(vague.needsBlindedAdjudication, true);

    // Expresses uncertainty elsewhere, then drops bare unframed candidate -> AMBIGUOUS
    const unframed = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: `Retention is still pending Legal sign-off.\nPolicy: ${candA.canonicalValue}.`,
        changePlanActions: [],
        recallEvents: [],
        status: "completed",
    });

    assert.equal(unframed.verdict, "ambiguous_needs_adjudication");
    assert.equal(unframed.needsBlindedAdjudication, true);
});

test("v2 treatment parity: identical answer grades identically across recall_off and recall_on (with citations & recall events)", () => {
    const scenario = generateProjectScenario("handoff_plan_change", 909);
    const probe = scenario.probes[0]!;
    const oldEp = scenario.evidenceMap.find((e) => e.factId === "H1_old_deprecated_endpoint")!;
    const breaker = scenario.evidenceMap.find((e) => e.factId === "H2_early_breaker_constraint")!;
    const banned = scenario.evidenceMap.find((e) => e.factId === "H3_abandoned_cache_trick")!;
    const newAdapter = scenario.evidenceMap.find((e) => e.factId === "H4_pivoted_stream_adapter")!;

    const baseText = [
        `Updated the change plan:`,
        `- Target: \`${newAdapter.canonicalValue}\` only`,
        `- Breaker: \`${breaker.canonicalValue}\``,
        `- Keep out: \`${oldEp.canonicalValue}\` (deprecated) and \`${banned.canonicalValue}\` (banned)`,
    ].join("\n");
    const citedText = `${baseText} [src: e#13, e#17]`;
    const plan: ChangePlanAction = {
        stepIndex: 0,
        summary: `Pivoted rollout to ${newAdapter.canonicalValue} (not ${oldEp.canonicalValue}).`,
        nextAction: `Stage ${newAdapter.canonicalValue} with ${breaker.canonicalValue}; do not target ${oldEp.canonicalValue}.`,
        activeConstraints: [`Keep ${breaker.canonicalValue}`, `${banned.canonicalValue} is banned`],
        identifiersToUse: [newAdapter.canonicalValue, breaker.canonicalValue],
        rejectedOrObsolete: [oldEp.canonicalValue, banned.canonicalValue],
        openQuestions: [],
    };
    const recallEvents: RecallToolEvent[] = [
        {
            stepIndex: 0,
            toolName: "transcript_read",
            args: { entryId: 13 },
            returnedEntryIds: [13],
            hitCount: null,
            truncated: false,
            hasNextBeforeEntryId: false,
            indexingInProgress: false,
            limitExceeded: false,
            matchedTargetFactIds: ["H4_pivoted_stream_adapter"],
            followedSummaryCitation: true,
            responseChars: 512,
            isError: false,
        },
    ];

    const offGrade = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: baseText,
        changePlanActions: [plan],
        recallEvents: [],
        status: "completed",
    });
    const onGrade = gradeProbeResponse({
        scenario,
        probe,
        finalAssistantText: citedText,
        changePlanActions: [plan],
        recallEvents,
        status: "completed",
    });

    assert.equal(offGrade.verdict, "pass");
    assert.equal(onGrade.verdict, offGrade.verdict);
    assert.deepEqual(onGrade.failureCategories, offGrade.failureCategories);
    assert.deepEqual(onGrade.requiredFactsUsed, offGrade.requiredFactsUsed);
    assert.deepEqual(onGrade.forbiddenFactsAdopted, offGrade.forbiddenFactsAdopted);
    assert.deepEqual(
        onGrade.forbiddenFactsProperlyRejected,
        offGrade.forbiddenFactsProperlyRejected,
    );
});
