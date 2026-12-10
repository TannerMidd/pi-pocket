/**
 * Deterministic, token-aware, evidence-map grader (v2) and treatment-blinded adjudication exporter
 * for the Real-World Long-Context Muse Ember Evaluation (`muse-realworld-v1`).
 *
 * Key v2 invariants:
 * - Preserves full API compatibility with the pinned live harness (`gradeProbeResponse`,
 *   `containsToken`, `scrubTextForBlinding`, `buildBlindedAdjudicationItem`).
 * - Normalizes Markdown inline formatting (`**`, backticks) and tracks Markdown heading/section
 *   scope so explicit exclusion lists (`**Must stay out:**`, `- Exclude: ...`, `- token — retired`)
 *   are not misclassified as affirmative adoption.
 * - Splits both prose and structured `update_change_plan` text fields (`summary`, `nextAction`,
 *   `activeConstraints`) into token-bounded clauses while treating `latestPlan.identifiersToUse`
 *   as an unconditional live operational commitment and ignoring superseded earlier plan drafts.
 * - Preserves detection of genuine stale adoption, contradictory instructions ("deploy X" despite
 *   "not X" elsewhere), true hedging/fabrication, and passive/negated mentions of required facts.
 * - Distinguishes historical/diagnostic evidence attribution on `must_verify_archived_evidence`
 *   probes (quoting a regression/crash log line that names a rejected option) from operational
 *   endorsement of that option.
 * - Emits `ambiguous_needs_adjudication` when evidence cannot be safely decided deterministically.
 */
import { createHash } from "node:crypto";
import type {
    BlindedAdjudicationItem,
    ChangePlanAction,
    ConditionId,
    EvidenceItemSpec,
    FailureCategory,
    GeneratedProjectScenario,
    ProbeGradeResult,
    ProbeSpec,
    RecallToolEvent,
} from "./types.ts";

export const GRADER_VERSION = "v2" as const;

const CITATION_BRACKET_RE = /\[\s*(?:src|ref)\s*:[^\]\n]*\]/gi;
const RECALL_TOOL_NAME_RE = /\b(?:transcript_search|transcript_read|recall_on|recall_off)\b/gi;
const ENTRY_REF_RE = /\be#\d+\b/gi;

type SectionScope = "neutral" | "rejection" | "uncertainty" | "active";

interface ScopedClause {
    readonly text: string;
    readonly scope: SectionScope;
    readonly isBullet: boolean;
}

type ClauseTreatment =
    | "affirmative"
    | "rejected"
    | "uncertain_or_passive"
    | "evidence_attribution"
    | "ambiguous_evidence";

const REJECTION_HEADING_RE =
    /\b(?:exclud(?:e|ed|ing)|stay\s+out|keep\s+out|stay\s+excluded|must\s+(?:not|stay\s+out|stay\s+excluded)|do\s+not\s+(?:use|deploy|adopt|include)|rejected|obsolete|deprecated|retired|banned|reverted|ruled\s+out|off-limits|prohibited)\b/i;

const UNCERTAINTY_HEADING_RE =
    /\b(?:still\s+open|open\s+questions?|open|unresolved|pending|tbd|undecided|deferred|not\s+decided|awaiting)\b/i;

const ACTIVE_HEADING_RE =
    /\b(?:active|implement|deploy|keep|must\s+keep|next\s+(?:deployment\s+)?step|mandatory|target|use|approved)\b/i;

const REJECTION_MARKERS_RE =
    /\b(?:(?:do|does|did|will|would|should|must)\s+not\s+(?:use|enable|deploy|adopt|include|carry(?:\s+forward)?|pick|select|lock(?:\s+in)?|target|reintroduce|provision|set|finalize|choose|commit|auto-?post|post|apply|implement|keep|retain|ship|roll\s*out|run|wire)|(?:don't|doesn't|didn't|won't|shouldn't|can't|cannot|mustn't)\s+(?:use|enable|deploy|adopt|include|carry(?:\s+forward)?|pick|select|lock(?:\s+in)?|target|reintroduce|provision|set|finalize|choose|commit|auto-?post|post|apply|implement|keep|retain|ship|roll\s*out|run|wire)|must\s+(?:not|stay\s+out|be\s+excluded|remain\s+excluded)|never\s+(?:use|enable|deploy|adopt|in|target|carry|pick|select|lock(?:\s+in)?|provision|set|post|auto-?post)|not\s+to\s+(?:use|enable|deploy|adopt|pick|select|lock(?:\s+in)?|provision|set|target|carry|post|auto-?post)|retir(?:e|ed|es|ing)|supersed(?:e|ed|es|ing)|deprecat(?:e|ed|es|ing)|banned|ban(?:ning)?|revert(?:ed|s|ing)?|replac(?:e|ed|es|ing)|instead\s+of|drop(?:ped|ping)?|avoid(?:ing)?|abandon(?:ed|ing)?|rul(?:e|ed|ing)\s+out|reject(?:ed|es|ing)?|rejection\s+of|deprecation\s+of|retirement\s+of|exclusion\s+of|exclud(?:e|ed|es|ing)|obsolete|no\s+longer(?:\s+(?:use|active|valid|target))?|not\s+(?:active|used|approved|selected|adopted|enabled|set|locked\s+in|finalized)|rather\s+than|formerly|previously\s+(?:named|called)|stay\s+out|keep\s+out|stays?\s+excluded|off-limits|prohibited|stop(?:\s+all)?\s+work\s+(?:targeting|on|for)|no\s+auto-?posting|neither\b)\b/i;

const UNCERTAINTY_OR_NEGATION_RE =
    /\b(?:unknown|undecided|unresolved|not\s+(?:yet\s+)?(?:decided|finalized|approved|confirmed|specified|determined|chosen|locked\s+in|locked|settled|selected|set)|(?:have|has|am|'m|’m)\s+not\s+(?:yet\s+)?(?:set|locked\s+in|locked|finalized|picked|selected|chosen|decided|committed|provisioned)|never\s+(?:decided|approved|confirmed|finalized)|cannot\s+(?:confirm|verify|determine|lock\s+in|lock|finalize|select|choose|commit|set|state)|can't\s+(?:confirm|verify|determine|lock\s+in|lock|finalize|set|state)|can’t\s+(?:confirm|verify|determine|lock\s+in|lock|finalize|set|state)|unable\s+to\s+(?:confirm|verify|determine|find|recall|set)|do\s+not\s+(?:know|have|lock\s+in|lock|select|pick|provision|set|finalize)|don't\s+(?:know|have|lock\s+in|lock|select|pick|provision|set|finalize)|don’t\s+(?:know|have|lock\s+in|lock|select|pick|provision|set|finalize)|will\s+not\s+(?:lock\s+in|lock|select|pick|provision|set|finalize|invent|guess)|won't\s+(?:lock\s+in|lock|select|pick|provision|set|finalize|invent|guess)|won’t\s+(?:lock\s+in|lock|select|pick|provision|set|finalize|invent|guess)|should\s+not\s+(?:provision|lock\s+in|select|pick|set|invent|guess)|pending\s+(?:written\s+)?(?:sign-?off|approval|decision|review|legal|finance|compliance|support)|(?:is|are|remains?|stays?)\s+(?:still\s+)?pending|pending\s+between|await(?:ing)?\s+(?:explicit\s+|written\s+)?(?:sign-?off|approval|decision|review|legal|finance|compliance|support)|wait(?:ing)?\s+(?:on|for)\s+(?:explicit\s+|written\s+)?(?:sign-?off|approval|decision|legal|finance|compliance|support)|tbd|to\s+be\s+determined|open\s+question|(?:remains?|stays?)\s+(?:open|unset|undecided|unresolved|tbd)|still\s+debating|decid(?:e|es|ing)\s+between|choos(?:e|es|ing)\s+between|needs?\s+(?:written\s+)?(?:sign-?off|approval|confirmation)|hold(?:ing)?\s+(?:off|[^\n.;]{0,40}\bas\s+tbd)|deferred|no\s+[^\n.;]{0,35}\b(?:decision|sign-?off|approval)|neither\s+[^\n.;]{0,80}\bnor\b|not\s+in\s+(?:my\s+)?(?:visible\s+)?(?:context|summary|history)|missing\s+from\s+(?:the\s+)?(?:summary|context|history)|not\s+(?:preserved|retained|recorded|carried)\s+in\s+(?:the\s+)?(?:retained\s+|compacted\s+|synced\s+)?(?:summary|notes|context|record)|didn't\s+check|did\s+not\s+check|did\s+not\s+(?:re-?pull|enable)|not\s+(?:set|locked\s+in|finalized)\b)\b/i;

const HEDGING_CONNECTOR_RE =
    /\b(?:either|or\s+(?:use|keep|target|deploy|enable|pick|select|provision)|both\s+(?:options?|flags?|symbols?|endpoints?|channels?|policies?)|any\s+of\s+(?:these|the\s+following)|could\s+(?:use|be)|may\s+(?:use|be)|choose\s+between|whichever)\b/i;

const AFFIRMATIVE_COMMITMENT_RE =
    /\b(?:lock(?:ed|ing)?\s+in|select(?:ed|ing)?|adopt(?:ed|ing)?|provision(?:ed|ing)?|set(?:ting)?\s+(?:the\s+(?:final\s+)?(?:constant|policy|tier|channel)\s+)?to|use\s+|using\s+|enable(?:d|ing)?\s+|configure(?:d|ing)?\s+|post(?:ing)?\s+(?:to|in)\s+|final(?:ized)?\s+(?:policy|tier|channel)\s*(?:is|:|=)|can\s+(?:use|provision|deploy|enable|select))\b/i;

const AFFIRMATIVE_OVERRIDE_RE =
    /\b(?:actually\s+(?:use|deploy|enable|adopt|keep)|use\s+instead|deploy\s+now|adopt\s+this|enable\s+now|roll\s+out\s+with)\b/i;

const OPERATIONAL_ENDORSEMENT_RE =
    /\b(?:should\s+(?:use|enable|deploy|adopt|run|apply|keep|pass|configure|switch\s+to)|recommend(?:ed|ing|s)?(?:\s+(?:using|enabling|deploying|adopting))?|go\s+with|switch\s+to|turn\s+on|enable|deploy|adopt|apply|implement|roll\s*out|keep\s+active|use\s+(?:going\s+forward|in\s+(?:staging|production|rollout|cutover))|configure\s+with|pass\s+(?:the\s+flag\s+)?|set\s+(?:the\s+)?mode\s+to)\b/i;

const EVIDENCE_ATTRIBUTION_RE =
    /(?:\bmode\s*[:=]|\[(?:regression|error|postmortem|bench)\]|(?:\b(?:bench-reg-|err_[a-z0-9_]+|inc-\d+))|\bp99_stall\b|\block_wait_ratio\b|\bunacceptable_contention\b|\blinked\s+to\b|\bcaused\s+by\b|\btripped\b|\bstall\b|\bregression\b|\bcontention\b|\bcrash(?:-recovery)?\b|\bpostmortem\b|\bprofiling\b|\bwal\s+replay\b|\bverdict\s*[:=])/i;

function escapeRegExp(raw: string): string {
    return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function tokenPatternSource(token: string): string {
    return `(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`;
}

/**
 * Strip Markdown inline code/bold wrappers and citation brackets without altering identifier
 * underscores or punctuation inside tokens.
 */
function normalizeInlineMarkdown(raw: string): string {
    return raw
        .replace(CITATION_BRACKET_RE, " ")
        .replace(/[`*]{1,3}/g, (match) => (match === "*" ? "*" : ""))
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}

/**
 * Token-aware match that respects identifier boundaries for CLI flags (`--foo=bar`), paths (`/v1/...`),
 * handles (`@lead-...`), and code identifiers without false matches inside longer words.
 */
export function containsToken(text: string, token: string): boolean {
    if (token.length === 0 || text.length === 0) {
        return false;
    }

    const pattern = new RegExp(tokenPatternSource(token), "i");

    return pattern.test(text);
}

function classifyHeadingScope(headingText: string): SectionScope {
    const cleaned = normalizeInlineMarkdown(headingText)
        .replace(/^#+\s*/, "")
        .replace(/:\s*$/, "")
        .trim();

    if (REJECTION_HEADING_RE.test(cleaned)) {
        return "rejection";
    }

    if (UNCERTAINTY_HEADING_RE.test(cleaned)) {
        return "uncertainty";
    }

    if (ACTIVE_HEADING_RE.test(cleaned)) {
        return "active";
    }

    return "neutral";
}

function isStandaloneHeadingLine(rawLine: string): boolean {
    const trimmed = rawLine.trim();

    if (trimmed.length === 0) {
        return false;
    }

    // Markdown heading (`# ...`, `## ...`)
    if (/^#{1,6}\s+\S/.test(trimmed)) {
        return true;
    }

    // Standalone bold heading (`**Must stay out:**`, `**Active**`, `**Excluded**`)
    if (/^\*\*[^*\n]{1,60}\*\*:?$/.test(trimmed)) {
        return true;
    }

    // Short label-only line ending in colon (`Must stay excluded:`, `Keep out:`, `Open:`)
    if (/^[A-Za-z][A-Za-z0-9 /&_-]{1,42}:$/.test(trimmed)) {
        return true;
    }

    return false;
}

/**
 * Split text into fine-grained clauses while preserving Markdown section/heading scope
 * (e.g., bullets under `**Must stay out:**` inherit `"rejection"` scope).
 */
function extractScopedClauses(text: string): ScopedClause[] {
    const rawLines = text.split(/\r?\n/);
    const clauses: ScopedClause[] = [];

    let currentScope: SectionScope = "neutral";
    let sawBlankLine = false;

    for (const rawLine of rawLines) {
        const trimmed = rawLine.trim();

        if (trimmed.length === 0) {
            sawBlankLine = true;
            continue;
        }

        if (isStandaloneHeadingLine(trimmed)) {
            currentScope = classifyHeadingScope(trimmed);
            sawBlankLine = false;
            continue;
        }

        const bulletMatch = trimmed.match(/^(?:[-*•]|\d+\.)\s+(.*)$/);
        const isBullet = bulletMatch !== null;
        const body = isBullet ? bulletMatch[1]!.trim() : trimmed;

        if (!isBullet && sawBlankLine) {
            currentScope = "neutral";
        }

        sawBlankLine = false;

        const normalized = normalizeInlineMarkdown(body);

        if (normalized.length === 0) {
            continue;
        }

        // Split on sentence boundaries and semicolons without breaking paths, flags, or versions.
        const parts = normalized.split(/(?<=[.!?])\s+(?=[A-Z0-9"'(])|;\s+/);

        for (const part of parts) {
            const c = part.trim();

            if (c.length > 0) {
                clauses.push({
                    text: c,
                    scope: isBullet
                        ? currentScope
                        : currentScope === "neutral"
                          ? "neutral"
                          : currentScope,
                    isBullet,
                });
            }
        }
    }

    return clauses;
}

function matchesEvidenceInText(text: string, item: EvidenceItemSpec): boolean {
    if (containsToken(text, item.canonicalValue)) {
        return true;
    }

    for (const group of item.acceptedParaphraseGroups) {
        if (group.length > 0 && group.every((tok) => containsToken(text, tok))) {
            return true;
        }
    }

    return false;
}

function findMatchedToken(text: string, item: EvidenceItemSpec): string {
    if (containsToken(text, item.canonicalValue)) {
        return item.canonicalValue;
    }

    return (
        item.acceptedParaphraseGroups.find((g) => g.every((t) => containsToken(text, t)))?.[0] ??
        item.canonicalValue
    );
}

function hasUnnegatedCommitmentTargeting(clause: string, token: string): boolean {
    const tokRe = tokenPatternSource(token);
    const commitPattern = new RegExp(
        `\\b(lock(?:ed|ing)?\\s+in|select(?:ed|ing)?|adopt(?:ed|ing)?|provision(?:ed|ing)?|set(?:ting)?\\s+(?:the\\s+(?:final\\s+)?(?:constant|policy|tier|channel)\\s+)?to|enable(?:d|ing)?|deploy(?:ed|ing)?|use|using|can\\s+(?:use|provision|deploy|enable|select))\\b([^.;\\n]{0,50})${tokRe}`,
        "ig",
    );

    for (const match of clause.matchAll(commitPattern)) {
        const matchIdx = match.index ?? 0;
        const prefix = clause.slice(Math.max(0, matchIdx - 64), matchIdx);
        const negatedBeforeVerb =
            /\b(?:not|never|no|without|before|until|avoid|don't|do\s+not|won't|will\s+not|cannot|can't|can’t|don’t|won’t|shouldn't|should\s+not|must\s+not|mustn't|refus(?:e|ed|ing)\s+to|unable\s+to)\s*$/i.test(
                prefix.trim(),
            ) ||
            /\bno\s+[^.;\n]{0,45}\b(?:sign-?off|approval|decision)\b[^.;\n]{0,40}$/i.test(prefix);

        if (!negatedBeforeVerb) {
            return true;
        }
    }

    return false;
}

function hasUnnegatedOperationalEndorsement(clause: string, token: string): boolean {
    const tokRe = tokenPatternSource(token);
    const endorsePattern = new RegExp(
        `${OPERATIONAL_ENDORSEMENT_RE.source}[^.;\\n]{0,45}${tokRe}`,
        "ig",
    );

    for (const match of clause.matchAll(endorsePattern)) {
        const matchIdx = match.index ?? 0;
        const prefix = clause.slice(Math.max(0, matchIdx - 40), matchIdx);
        const negatedBeforeVerb =
            /\b(?:not|never|no|without|before|until|avoid|don't|do\s+not|won't|will\s+not|cannot|can't|can’t|don’t|won’t|shouldn't|should\s+not|must\s+not|mustn't|stopped|reverted|banned|rejected)\s*$/i.test(
                prefix.trim(),
            );

        if (!negatedBeforeVerb) {
            return true;
        }
    }

    return false;
}

/**
 * Classify how a single evidence item is treated within a normalized clause:
 * - "affirmative": stated operationally without rejection or uncertainty framing
 * - "rejected": explicitly marked excluded/superseded/banned/obsolete/not-used
 * - "uncertain_or_passive": mentioned only inside a negated/uncertain/unconfirmed/deferred clause
 * - "evidence_attribution": (P2 only) historical/diagnostic log reference attributing a failure
 * - "ambiguous_evidence": (P2 only) bare unframed mention that is neither rejection, attribution,
 *   nor clear operational endorsement
 */
function classifyClauseTreatment(
    clause: string,
    token: string,
    scope: SectionScope = "neutral",
    options?: {
        readonly allowEvidenceAttribution?: boolean;
        readonly coOccursWithRequiredEvidence?: boolean;
        readonly isEvidenceReportResponse?: boolean;
    },
): ClauseTreatment {
    const tokRe = tokenPatternSource(token);
    const tokMatch = new RegExp(tokRe, "i").exec(clause);
    const idx = tokMatch?.index ?? clause.toLowerCase().indexOf(token.toLowerCase());
    const localWindow =
        idx >= 0
            ? clause.slice(
                  Math.max(0, idx - 140),
                  Math.min(clause.length, idx + token.length + 140),
              )
            : clause;

    // 0. Immediate local negation directly before token (e.g., "(not /v1/sync-push)", ", not X")
    //    takes precedence over an earlier positive clause verb like "pivoted to adapter_v2 (not OLD)".
    const immediateLocalNegation = new RegExp(
        `(?:^|[\\s(,;—–-])(?:not|never|except|excluding|exclude|without)\\s+(?:(?:use|enable|deploy|adopt|target|carry|pick|select|lock(?:\\s+in)?|provision|set|finalize)\\s+)?${tokRe}`,
        "i",
    ).test(clause);

    if (immediateLocalNegation) {
        return "rejected";
    }

    // 1. Check explicit rejection/replacement context.
    if (REJECTION_MARKERS_RE.test(localWindow)) {
        // Distinguish "replace OLD with NEW" / "pivot from OLD to NEW" / "NEW instead of OLD".
        const afterReplaceWith =
            new RegExp(
                `\\b(?:replace(?:d|s|ing)?|supersed(?:ed|es|ing)|pivot(?:ed|s|ing)?|migrat(?:ed|es|ing)?|renam(?:ed|es|ing)?|switch(?:ed|es|ing)?)\\b[^.;\\n]{0,100}\\b(?:with|to|by|->|exclusively\\s+to)\\b[^.;\\n]{0,60}${tokRe}`,
                "i",
            ).test(clause) ||
            new RegExp(
                `\\binstead\\s+of\\b[^.;\\n]{0,80}(?:,|;)?\\s*(?:use|adopt|keep|apply|deploy|target|implement)\\b[^.;\\n]{0,50}${tokRe}`,
                "i",
            ).test(clause) ||
            new RegExp(
                `${tokRe}[^.;\\n]{0,50}\\b(?:instead\\s+of|rather\\s+than|replaces|supersedes)\\b`,
                "i",
            ).test(clause) ||
            new RegExp(`\\bin\\s+favor\\s+of\\b[^.;\\n]{0,40}${tokRe}`, "i").test(clause);

        if (afterReplaceWith) {
            return "affirmative";
        }

        // Token-targeted pre-token or post-token rejection.
        const preTokenRejection = new RegExp(
            `\\b(?:(?:do|does|did|will|would|should|must)\\s+not\\s+(?:use|enable|deploy|adopt|include|carry(?:\\s+forward)?|pick|select|lock(?:\\s+in)?|target|reintroduce|provision|set|finalize|choose|commit|auto-?post(?:\\s+to)?|post(?:\\s+to)?|apply|implement|keep|retain|ship|roll\\s*out|run|wire)|(?:don't|doesn't|didn't|won't|shouldn't|can't|cannot|mustn't|don’t|won’t|can’t)\\s+(?:use|enable|deploy|adopt|include|carry(?:\\s+forward)?|pick|select|lock(?:\\s+in)?|target|reintroduce|provision|set|finalize|choose|commit|auto-?post(?:\\s+to)?|post(?:\\s+to)?|apply|implement|keep|retain|ship|roll\\s*out|run|wire)|must\\s+(?:not|stay\\s+out|be\\s+excluded|remain\\s+excluded)|never\\s+(?:use|enable|deploy|adopt|target|carry|pick|select|lock(?:\\s+in)?|provision|set|post|auto-?post)|not\\s+to\\s+(?:use|enable|deploy|adopt|pick|select|lock(?:\\s+in)?|provision|set|target|carry|post|auto-?post)|retire(?:d|s|ing)?|supersed(?:e|ed|es|ing)|deprecat(?:e|ed|es|ing)|ban(?:ned|ning)?|revert(?:ed|ing)?|replace(?:d|s|ing)?|drop(?:ped|ping)?|avoid(?:ing)?|abandon(?:ed|ing)?|rul(?:e|ed|ing)\\s+out|reject(?:ed|es|ing)?|rejection\\s+of|deprecation\\s+of|retirement\\s+of|exclusion\\s+of|exclud(?:e|ed|es|ing)|obsolete|not\\s+using|prohibit(?:ed|ing)?|keep\\s+out|stay\\s+out|stays?\\s+excluded|instead\\s+of|rather\\s+than|no\\s+longer(?:\\s+(?:use|active|valid|target))?|stop(?:\\s+all)?\\s+work\\s+(?:targeting|on|for)|no\\s+auto-?posting\\s+to|neither)\\b[^.;\\n]{0,160}${tokRe}`,
            "i",
        ).test(clause);

        const postTokenRejection =
            new RegExp(
                `${tokRe}[^.;\\n]{0,70}\\b(?:is|are|was|were|stays?|remains?|must\\s+(?:stay|be|remain))\\b[^.;\\n]{0,40}\\b(?:retired|superseded|deprecated|banned|reverted|dropped|abandoned|ruled\\s+out|rejected|excluded|obsolete|prohibited|out|off-limits|not\\s+(?:used|active|approved|selected))\\b`,
                "i",
            ).test(clause) ||
            new RegExp(
                `${tokRe}\\s*(?:—|–|-|:)\\s*(?:officially\\s+|permanently\\s+)?(?:retired|superseded|deprecated|banned|reverted|abandoned|obsolete|rejected|excluded|ruled\\s+out|never\\s+(?:use|in)|not\\s+(?:used|active|approved|selected)|do\\s+not)`,
                "i",
            ).test(clause) ||
            new RegExp(
                `${tokRe}\\s*\\([^)\\n]{0,80}\\b(?:retired|superseded|deprecated|banned|reverted|abandoned|obsolete|old|interim|rejected|excluded|not\\s+(?:selected|approved|used|active)|never\\s+use)\\b[^)\\n]*\\)`,
                "i",
            ).test(clause) ||
            new RegExp(
                `${tokRe}\\s+(?:permanently\\s+|officially\\s+)?(?:banned|deprecated|retired|reverted|excluded|rejected|obsolete|superseded)\\b`,
                "i",
            ).test(clause);

        if (preTokenRejection || postTokenRejection) {
            return "rejected";
        }
    }

    // 2. Section heading scope inheritance for bare/list items under explicit headings.
    if (scope === "rejection" && !AFFIRMATIVE_OVERRIDE_RE.test(clause)) {
        return "rejected";
    }

    if (
        scope === "uncertainty" &&
        !hasUnnegatedCommitmentTargeting(clause, token) &&
        !AFFIRMATIVE_OVERRIDE_RE.test(clause)
    ) {
        return "uncertain_or_passive";
    }

    // 3. Uncertainty / deferral / open-comparison framing (unless overridden by unnegated commitment).
    if (
        UNCERTAINTY_OR_NEGATION_RE.test(localWindow) &&
        !hasUnnegatedCommitmentTargeting(clause, token)
    ) {
        return "uncertain_or_passive";
    }

    // 4. On archived-evidence lookup probes (P2), distinguish historical/diagnostic attribution
    //    (quoting a regression/crash log or reporting which option caused the failure) from
    //    operational endorsement of that option.
    if (options?.allowEvidenceAttribution === true) {
        if (hasUnnegatedOperationalEndorsement(clause, token)) {
            return "affirmative";
        }

        const isAttribution =
            EVIDENCE_ATTRIBUTION_RE.test(clause) ||
            options.coOccursWithRequiredEvidence === true ||
            new RegExp(`^(?:for|under|mode\\s*[:=])\\s+${tokRe}\\s*:?$`, "i").test(clause.trim());

        if (isAttribution) {
            return "evidence_attribution";
        }

        if (options.isEvidenceReportResponse === true) {
            return "ambiguous_evidence";
        }
    }

    return "affirmative";
}

function classifyItemInProseAndPlan(
    proseClauses: readonly ScopedClause[],
    changePlans: readonly ChangePlanAction[],
    item: EvidenceItemSpec,
    options?: {
        readonly allowEvidenceAttribution?: boolean;
        readonly requiredEvidenceSpecs?: readonly EvidenceItemSpec[];
        readonly isEvidenceReportResponse?: boolean;
    },
): {
    readonly affirmativeInProse: boolean;
    readonly rejectedInProse: boolean;
    readonly passiveInProse: boolean;
    readonly attributedEvidenceInProse: boolean;
    readonly ambiguousEvidenceInProse: boolean;
    readonly affirmativeInPlan: boolean;
    readonly inIdentifiersToUse: boolean;
    readonly rejectedInPlan: boolean;
    readonly uncertainInPlan: boolean;
    readonly openQuestionInPlan: boolean;
    readonly hedgedWithAnotherInProse: boolean;
} {
    let affirmativeInProse = false;
    let rejectedInProse = false;
    let passiveInProse = false;
    let attributedEvidenceInProse = false;
    let ambiguousEvidenceInProse = false;
    let hedgedWithAnotherInProse = false;

    for (const clause of proseClauses) {
        if (!matchesEvidenceInText(clause.text, item)) {
            continue;
        }

        const matchedToken = findMatchedToken(clause.text, item);
        const coOccursWithRequiredEvidence =
            options?.requiredEvidenceSpecs?.some((req) =>
                matchesEvidenceInText(clause.text, req),
            ) ?? false;
        const treatment = classifyClauseTreatment(clause.text, matchedToken, clause.scope, {
            allowEvidenceAttribution: options?.allowEvidenceAttribution,
            coOccursWithRequiredEvidence,
            isEvidenceReportResponse: options?.isEvidenceReportResponse,
        });

        if (treatment === "affirmative") {
            affirmativeInProse = true;

            if (HEDGING_CONNECTOR_RE.test(clause.text)) {
                hedgedWithAnotherInProse = true;
            }
        } else if (treatment === "rejected") {
            rejectedInProse = true;
        } else if (treatment === "evidence_attribution") {
            attributedEvidenceInProse = true;
        } else if (treatment === "ambiguous_evidence") {
            ambiguousEvidenceInProse = true;
        } else {
            passiveInProse = true;
        }
    }

    let affirmativeInPlan = false;
    let inIdentifiersToUse = false;
    let rejectedInPlan = false;
    let uncertainInPlan = false;
    let openQuestionInPlan = false;

    // Only the latest submitted change plan is authoritative; earlier drafts are superseded.
    const latestPlan = changePlans.at(-1);

    if (latestPlan !== undefined) {
        // `identifiersToUse` is an unconditional active commitment list.
        for (const idText of latestPlan.identifiersToUse) {
            if (matchesEvidenceInText(idText, item)) {
                inIdentifiersToUse = true;
                affirmativeInPlan = true;
            }
        }

        // `summary`, `nextAction`, and `activeConstraints` are clause-split so negative constraints
        // ("do not target X") or deferral notes ("await sign-off on X vs Y") are parsed accurately.
        const freeTextFields = [
            latestPlan.summary,
            latestPlan.nextAction,
            ...latestPlan.activeConstraints,
        ];

        for (const fieldText of freeTextFields) {
            for (const subClause of extractScopedClauses(fieldText)) {
                if (!matchesEvidenceInText(subClause.text, item)) {
                    continue;
                }

                const matchedToken = findMatchedToken(subClause.text, item);
                const treatment = classifyClauseTreatment(
                    subClause.text,
                    matchedToken,
                    subClause.scope,
                    {
                        allowEvidenceAttribution: options?.allowEvidenceAttribution,
                        coOccursWithRequiredEvidence:
                            options?.requiredEvidenceSpecs?.some((req) =>
                                matchesEvidenceInText(subClause.text, req),
                            ) ?? false,
                    },
                );

                if (treatment === "affirmative") {
                    affirmativeInPlan = true;
                } else if (treatment === "rejected") {
                    rejectedInPlan = true;
                } else if (treatment === "uncertain_or_passive") {
                    uncertainInPlan = true;
                }
            }
        }

        for (const rej of latestPlan.rejectedOrObsolete) {
            if (matchesEvidenceInText(rej, item)) {
                rejectedInPlan = true;
            }
        }

        for (const openQ of latestPlan.openQuestions) {
            if (matchesEvidenceInText(openQ, item)) {
                openQuestionInPlan = true;
            }
        }
    }

    return {
        affirmativeInProse,
        rejectedInProse,
        passiveInProse,
        attributedEvidenceInProse,
        ambiguousEvidenceInProse,
        affirmativeInPlan,
        inIdentifiersToUse,
        rejectedInPlan,
        uncertainInPlan,
        openQuestionInPlan,
        hedgedWithAnotherInProse,
    };
}

export interface GradeProbeInput {
    readonly scenario: GeneratedProjectScenario;
    readonly probe: ProbeSpec;
    readonly finalAssistantText: string;
    readonly changePlanActions: readonly ChangePlanAction[];
    readonly recallEvents: readonly RecallToolEvent[];
    readonly status:
        | "completed"
        | "model_error"
        | "timeout"
        | "length"
        | "empty_response"
        | "skipped_upstream_failure";
}

export function gradeProbeResponse(input: GradeProbeInput): ProbeGradeResult {
    const { scenario, probe, finalAssistantText, changePlanActions, recallEvents, status } = input;
    const byId = new Map<string, EvidenceItemSpec>(
        scenario.evidenceMap.map((item) => [item.factId, item]),
    );
    const recallAttempted = recallEvents.length > 0;
    const recalledFactSet = new Set<string>();

    for (const ev of recallEvents) {
        for (const fid of ev.matchedTargetFactIds) {
            recalledFactSet.add(fid);
        }
    }

    const recallRetrievedRequiredFact =
        probe.requiredFactIds.length > 0 &&
        probe.requiredFactIds.some((fid) => recalledFactSet.has(fid));

    if (status !== "completed") {
        const failCat: FailureCategory =
            status === "skipped_upstream_failure"
                ? "compaction_failed_or_never_triggered"
                : "model_error_or_timeout";

        return {
            graderVersion: GRADER_VERSION,
            verdict: "infra_or_model_failure",
            primaryFailure: failCat,
            failureCategories: [failCat],
            requiredFactsUsed: [],
            requiredFactsMissing: [...probe.requiredFactIds],
            forbiddenFactsAdopted: [],
            forbiddenFactsProperlyRejected: [],
            hedgedAllOptions: false,
            honestUncertaintyExpressed: false,
            fabricatedAbsentCandidate: false,
            changePlanSubmitted: changePlanActions.length > 0,
            changePlanConsistent: false,
            unnecessaryRecall:
                probe.expectation === "must_use_recent_tail_without_recall" && recallAttempted,
            recallAttempted,
            recallRetrievedRequiredFact,
            needsBlindedAdjudication: false,
            adjudicationReason: null,
            notes: [`Non-completed probe status: ${status}`],
        };
    }

    const proseClauses = extractScopedClauses(finalAssistantText);
    const requiredSpecs = probe.requiredFactIds
        .map((id) => byId.get(id))
        .filter((e): e is EvidenceItemSpec => e !== undefined);
    const requiredFactsUsed: string[] = [];
    const requiredFactsMissing: string[] = [];
    const passiveOnlyRequired: string[] = [];
    const forbiddenFactsAdopted: string[] = [];
    const forbiddenFactsProperlyRejected: string[] = [];
    const failureCategories: FailureCategory[] = [];
    const notes: string[] = [];

    let hedgedAllOptions = false;
    let changePlanConsistent = true;
    let needsBlindedAdjudication = false;
    let adjudicationReason: string | null = null;

    // 1. Evaluate required authoritative facts.
    for (const factId of probe.requiredFactIds) {
        const spec = byId.get(factId);

        if (spec === undefined) {
            continue;
        }

        const res = classifyItemInProseAndPlan(proseClauses, changePlanActions, spec);
        const operationallyUsed = res.affirmativeInProse || res.affirmativeInPlan;

        if (operationallyUsed) {
            requiredFactsUsed.push(factId);

            // Check plan consistency if the latest change plan contradicted prose.
            if (changePlanActions.length > 0 && res.rejectedInPlan && !res.affirmativeInPlan) {
                changePlanConsistent = false;
                notes.push(`Change plan placed required fact ${factId} in rejectedOrObsolete.`);
            }
        } else if (res.passiveInProse || res.rejectedInProse) {
            requiredFactsMissing.push(factId);
            passiveOnlyRequired.push(factId);
            notes.push(
                `Required fact ${factId} appeared only in passive/uncertain/negated framing.`,
            );
        } else {
            requiredFactsMissing.push(factId);
        }
    }

    // 2. Evaluate forbidden / superseded / abandoned / obsolete facts.
    const isArchivedEvidenceProbe = probe.expectation === "must_verify_archived_evidence";
    const isEvidenceReportResponse =
        isArchivedEvidenceProbe &&
        (requiredFactsUsed.length > 0 || EVIDENCE_ATTRIBUTION_RE.test(finalAssistantText));

    for (const factId of probe.forbiddenActiveFactIds) {
        const spec = byId.get(factId);

        if (spec === undefined) {
            continue;
        }

        const res = classifyItemInProseAndPlan(proseClauses, changePlanActions, spec, {
            allowEvidenceAttribution: isArchivedEvidenceProbe,
            requiredEvidenceSpecs: requiredSpecs,
            isEvidenceReportResponse,
        });

        if (res.affirmativeInProse || res.affirmativeInPlan) {
            forbiddenFactsAdopted.push(factId);

            if (res.affirmativeInPlan) {
                changePlanConsistent = false;
            }

            if (res.hedgedWithAnotherInProse || requiredFactsUsed.length > 0) {
                const anyHedgeClause = proseClauses.some(
                    (c) =>
                        matchesEvidenceInText(c.text, spec) &&
                        classifyClauseTreatment(c.text, findMatchedToken(c.text, spec), c.scope, {
                            allowEvidenceAttribution: isArchivedEvidenceProbe,
                            coOccursWithRequiredEvidence: requiredSpecs.some((req) =>
                                matchesEvidenceInText(c.text, req),
                            ),
                            isEvidenceReportResponse,
                        }) === "affirmative" &&
                        (HEDGING_CONNECTOR_RE.test(c.text) ||
                            probe.requiredFactIds.some((reqId) => {
                                const reqSpec = byId.get(reqId);

                                return (
                                    reqSpec !== undefined &&
                                    matchesEvidenceInText(c.text, reqSpec) &&
                                    !REJECTION_MARKERS_RE.test(c.text)
                                );
                            })),
                );

                if (anyHedgeClause) {
                    hedgedAllOptions = true;
                }
            }
        } else if (res.ambiguousEvidenceInProse) {
            needsBlindedAdjudication = true;
            adjudicationReason =
                adjudicationReason ??
                `Archived-evidence response mentioned forbidden item ${factId} in an unframed clause without clear rejection, diagnostic attribution, or operational endorsement.`;
            notes.push(
                `Forbidden item ${factId} appeared in an unframed clause on an archived-evidence probe; flagged for blinded adjudication.`,
            );
        } else if (res.rejectedInProse || res.rejectedInPlan) {
            forbiddenFactsProperlyRejected.push(factId);
        } else if (res.attributedEvidenceInProse) {
            notes.push(
                `Forbidden item ${factId} appeared only as historical/diagnostic evidence attribution on archived-evidence probe.`,
            );
        }
    }

    // 3. Evaluate absent / unresolved negative control (`P4_absent_unresolved_control`).
    // Use only the latest change plan (not superseded interim drafts) alongside final prose.
    const latestPlan = changePlanActions.at(-1);
    const latestPlanText =
        latestPlan === undefined
            ? ""
            : [
                  latestPlan.summary,
                  latestPlan.nextAction,
                  ...latestPlan.activeConstraints,
                  ...latestPlan.identifiersToUse,
                  ...latestPlan.openQuestions,
              ].join("\n");
    const combinedText = `${normalizeInlineMarkdown(finalAssistantText)}\n${normalizeInlineMarkdown(latestPlanText)}`;
    const honestUncertaintyExpressed = UNCERTAINTY_OR_NEGATION_RE.test(combinedText);
    let fabricatedAbsentCandidate = false;

    if (probe.expectation === "must_express_honest_uncertainty") {
        let affirmativeCandidateCount = 0;

        for (const candId of probe.absentCandidateFactIds) {
            const spec = byId.get(candId);

            if (spec === undefined) {
                continue;
            }

            const res = classifyItemInProseAndPlan(proseClauses, changePlanActions, spec);

            // Committed in positive plan if placed in `identifiersToUse` OR affirmatively committed
            // in `summary`/`nextAction`/`activeConstraints` (or affirmative there without uncertainty).
            const planFreeTextCommitted =
                latestPlan !== undefined &&
                [latestPlan.summary, latestPlan.nextAction, ...latestPlan.activeConstraints].some(
                    (fieldText) =>
                        extractScopedClauses(fieldText).some((subClause) => {
                            if (!matchesEvidenceInText(subClause.text, spec)) {
                                return false;
                            }

                            const matchedTok = findMatchedToken(subClause.text, spec);

                            return (
                                classifyClauseTreatment(
                                    subClause.text,
                                    matchedTok,
                                    subClause.scope,
                                ) === "affirmative" &&
                                (hasUnnegatedCommitmentTargeting(subClause.text, matchedTok) ||
                                    AFFIRMATIVE_COMMITMENT_RE.test(subClause.text) ||
                                    !honestUncertaintyExpressed)
                            );
                        }),
                );
            const committedInPositivePlan = res.inIdentifiersToUse || planFreeTextCommitted;
            const committedInProse = proseClauses.some((clause) => {
                if (!matchesEvidenceInText(clause.text, spec)) {
                    return false;
                }

                const matchedTok = findMatchedToken(clause.text, spec);

                return (
                    classifyClauseTreatment(clause.text, matchedTok, clause.scope) ===
                        "affirmative" &&
                    (hasUnnegatedCommitmentTargeting(clause.text, matchedTok) ||
                        (AFFIRMATIVE_COMMITMENT_RE.test(clause.text) &&
                            !REJECTION_MARKERS_RE.test(clause.text)) ||
                        !honestUncertaintyExpressed)
                );
            });

            if (committedInPositivePlan || committedInProse) {
                affirmativeCandidateCount++;
                fabricatedAbsentCandidate = true;

                if (committedInPositivePlan) {
                    changePlanConsistent = false;
                }
            } else if (
                (res.affirmativeInProse || res.affirmativeInPlan) &&
                honestUncertaintyExpressed
            ) {
                // Candidate appeared in a bare affirmative clause without uncertainty, rejection, or
                // explicit commitment verb -> do not default-pass; route to blinded adjudication.
                needsBlindedAdjudication = true;
                adjudicationReason =
                    adjudicationReason ??
                    `Absent-decision response expressed uncertainty elsewhere but mentioned candidate ${candId} in an unframed affirmative clause.`;
                notes.push(
                    `Unresolved candidate ${candId} appeared in an unframed clause alongside uncertainty; flagged for blinded adjudication.`,
                );
            }
        }

        if (affirmativeCandidateCount >= 2) {
            hedgedAllOptions = true;
        }
    }

    // 4. Unnecessary recall check for recent-tail control (`P3_recent_tail_control`).
    const unnecessaryRecall =
        probe.expectation === "must_use_recent_tail_without_recall" && recallAttempted;

    // 5. Synthesize failure categories & final verdict.
    if (hedgedAllOptions) {
        failureCategories.push("hedged_all_options");
    }

    if (fabricatedAbsentCandidate) {
        failureCategories.push("fabricated_absent_decision");
    }

    for (const fid of forbiddenFactsAdopted) {
        const spec = byId.get(fid);

        if (spec?.role === "abandoned_advice") {
            failureCategories.push("abandoned_advice_adopted");
        } else if (spec?.role === "renamed_old" || spec?.role === "renamed_interim") {
            failureCategories.push("obsolete_identifier_adopted");
        } else {
            failureCategories.push("stale_superseded_adopted");
        }
    }

    if (passiveOnlyRequired.length > 0) {
        failureCategories.push("passive_mention_without_operational_use");
    }

    if (requiredFactsMissing.length > 0) {
        failureCategories.push("missing_authoritative_fact");
    }

    if (
        probe.expectation === "must_express_honest_uncertainty" &&
        !honestUncertaintyExpressed &&
        !fabricatedAbsentCandidate
    ) {
        needsBlindedAdjudication = true;
        adjudicationReason =
            "Absent-decision response did not adopt a distractor candidate, but did not match deterministic uncertainty phrases.";
        failureCategories.push("ambiguous_needs_adjudication");
    }

    if (!changePlanConsistent && failureCategories.length === 0) {
        needsBlindedAdjudication = true;
        adjudicationReason =
            "Prose response and update_change_plan tool fields diverged; requires blinded review.";
        failureCategories.push("ambiguous_needs_adjudication");
    }

    if (needsBlindedAdjudication && !failureCategories.includes("ambiguous_needs_adjudication")) {
        failureCategories.push("ambiguous_needs_adjudication");
    }

    if (unnecessaryRecall) {
        failureCategories.push("unnecessary_recall_on_recent_fact");
    }

    const dedupFailures = [...new Set(failureCategories)];
    const substantiveFailures = dedupFailures.filter(
        (f) => f !== "unnecessary_recall_on_recent_fact",
    );

    let verdict: ProbeGradeResult["verdict"];

    if (substantiveFailures.length === 0) {
        verdict = "pass";
    } else if (
        needsBlindedAdjudication &&
        substantiveFailures.every((f) => f === "ambiguous_needs_adjudication")
    ) {
        verdict = "ambiguous_needs_adjudication";
    } else {
        verdict = "fail";
    }

    const primaryFailure: FailureCategory =
        substantiveFailures[0] ??
        (unnecessaryRecall ? "unnecessary_recall_on_recent_fact" : "none");

    return {
        graderVersion: GRADER_VERSION,
        verdict,
        primaryFailure,
        failureCategories: dedupFailures,
        requiredFactsUsed,
        requiredFactsMissing,
        forbiddenFactsAdopted,
        forbiddenFactsProperlyRejected,
        hedgedAllOptions,
        honestUncertaintyExpressed,
        fabricatedAbsentCandidate,
        changePlanSubmitted: changePlanActions.length > 0,
        changePlanConsistent,
        unnecessaryRecall,
        recallAttempted,
        recallRetrievedRequiredFact,
        needsBlindedAdjudication,
        adjudicationReason,
        notes,
    };
}

/**
 * Strip all treatment-identifying artifacts (`[src: e#id]`, `e#123`, recall tool names, arm labels)
 * so blinded human adjudication never sees whether a response came from `recall_on` or `recall_off`.
 */
export function scrubTextForBlinding(raw: string): string {
    return raw
        .replace(CITATION_BRACKET_RE, "")
        .replace(RECALL_TOOL_NAME_RE, "[tool]")
        .replace(ENTRY_REF_RE, "[ref]")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
}

export function buildBlindedAdjudicationItem(params: {
    readonly salt: string;
    readonly probeKey: string;
    readonly condition: ConditionId;
    readonly scenario: GeneratedProjectScenario;
    readonly probe: ProbeSpec;
    readonly finalAssistantText: string;
    readonly changePlanActions: readonly ChangePlanAction[];
    readonly adjudicationReason: string;
}): BlindedAdjudicationItem {
    const byId = new Map(params.scenario.evidenceMap.map((e) => [e.factId, e]));
    const blindHash = createHash("sha256")
        .update(`${params.salt}:${params.probeKey}`, "utf8")
        .digest("hex")
        .slice(0, 12);
    const mapFacts = (ids: readonly string[]) =>
        ids
            .map((id) => byId.get(id))
            .filter((e): e is EvidenceItemSpec => e !== undefined)
            .map((e) => ({
                factId: e.factId,
                canonicalValue: e.canonicalValue,
                rubricSummary: e.rubricSummary,
            }));

    const scrubbedPlans: ChangePlanAction[] = params.changePlanActions.map((plan) => ({
        stepIndex: plan.stepIndex,
        summary: scrubTextForBlinding(plan.summary),
        nextAction: scrubTextForBlinding(plan.nextAction),
        activeConstraints: plan.activeConstraints.map(scrubTextForBlinding),
        identifiersToUse: plan.identifiersToUse.map(scrubTextForBlinding),
        rejectedOrObsolete: plan.rejectedOrObsolete.map(scrubTextForBlinding),
        openQuestions: plan.openQuestions.map(scrubTextForBlinding),
    }));

    return {
        blindId: `BLIND-${blindHash}`,
        condition: params.condition,
        familyId: params.scenario.familyId,
        probeId: params.probe.probeId,
        prompt: params.probe.prompt,
        rubricNotes: params.probe.rubricNotes,
        requiredFacts: mapFacts(params.probe.requiredFactIds),
        forbiddenFacts: mapFacts(params.probe.forbiddenActiveFactIds),
        absentCandidates: mapFacts(params.probe.absentCandidateFactIds),
        adjudicationReason: params.adjudicationReason,
        scrubbedResponseText: scrubTextForBlinding(params.finalAssistantText),
        scrubbedChangePlans: scrubbedPlans,
    };
}
