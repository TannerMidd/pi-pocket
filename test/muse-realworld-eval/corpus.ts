/**
 * Deterministic procedural generator for diverse, realistic synthetic software-engineering artifacts
 * (TypeScript modules, unified diffs, CI/test logs, load-test traces, RFC excerpts, incident notes).
 *
 * Uses zero real user/project data, zero repetitive dummy filler, and generates ~3.6M chars (~1.02M
 * estimated tokens) in < 250ms so full near-1M trajectories are practical and deterministic per seed.
 */
import type { SyntheticTurn, TaskFamilyId } from "./types.ts";

/** Fast deterministic Mulberry32 PRNG. */
export class SeededRng {
    #state: number;

    constructor(seed: number) {
        this.#state = seed >>> 0;
    }

    next(): number {
        this.#state = (this.#state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(this.#state ^ (this.#state >>> 15), 1 | this.#state);

        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    int(min: number, maxInclusive: number): number {
        return min + Math.floor(this.next() * (maxInclusive - min + 1));
    }

    pick<T>(items: readonly T[]): T {
        return items[Math.floor(this.next() * items.length)]!;
    }

    hex(len: number): string {
        let out = "";

        while (out.length < len) {
            out += Math.floor(this.next() * 16).toString(16);
        }

        return out.slice(0, len);
    }
}

const SUBSYSTEMS = [
    "ledger",
    "ingest",
    "dispatch",
    "catalog",
    "billing",
    "quota",
    "shard",
    "indexer",
    "checkpoint",
    "reconciler",
    "router",
    "snapshot",
    "compactor",
    "planner",
    "telemetry",
    "audit",
    "notifier",
    "validator",
    "backfill",
    "gateway",
] as const;

const ADJECTIVES = [
    "amber",
    "cedar",
    "cobalt",
    "flint",
    "granite",
    "harbor",
    "iron",
    "jasper",
    "linden",
    "marble",
    "nickel",
    "ochre",
    "pebble",
    "quartz",
    "river",
    "slate",
    "timber",
    "verdigris",
] as const;

const NOUNS = [
    "bridge",
    "conduit",
    "forge",
    "harbor",
    "loom",
    "mill",
    "nexus",
    "orchard",
    "pier",
    "relay",
    "silo",
    "spindle",
    "trestle",
    "vault",
    "weir",
    "yard",
] as const;

const REGIONS = [
    "us-east-va",
    "us-west-or",
    "eu-central-fra",
    "eu-north-arn",
    "ap-northeast-tyo",
    "ap-southeast-sin",
] as const;

const OPERATIONS = [
    "flushBatch",
    "verifyDigest",
    "advanceCursor",
    "rebalancePartitions",
    "acquireLease",
    "drainQueue",
    "hydrateWindow",
    "validateEnvelope",
    "commitWatermark",
    "compactSegment",
    "resolveRoute",
    "emitMetrics",
] as const;

const ERROR_CODES = [
    "E_LEASE_STALE",
    "E_CHECKSUM_DRIFT",
    "E_WATERMARK_LAG",
    "E_BACKPRESSURE_FULL",
    "E_CURSOR_SKEW",
    "E_SCHEMA_EPOCH",
    "E_POOL_SATURATED",
    "E_REPLAY_GAP",
    "E_QUORUM_TIMEOUT",
    "E_SEGMENT_LOCKED",
] as const;

export function makeCodename(rng: SeededRng): string {
    return `${rng.pick(ADJECTIVES)}-${rng.pick(NOUNS)}`;
}

/** Generate one realistic synthetic TypeScript service module (~targetChars). */
function generateSyntheticCodeArtifact(
    rng: SeededRng,
    serviceName: string,
    epochIndex: number,
    blockIndex: number,
    targetChars: number,
): { filePath: string; body: string } {
    const subsystem = SUBSYSTEMS[(epochIndex * 7 + blockIndex) % SUBSYSTEMS.length]!;
    const moduleNum = String(blockIndex + 1).padStart(3, "0");
    const filePath = `services/${serviceName}/src/${subsystem}/worker_${moduleNum}.ts`;
    const lines: string[] = [
        `// Synthetic module ${filePath} (epoch ${String(epochIndex + 1)}, revision ${rng.hex(8)})`,
        `import type { TraceSpan, StorageCursor, MetricSink } from "../runtime/contracts.ts";`,
        ``,
        `export interface ${subsystem[0]!.toUpperCase()}${subsystem.slice(1)}Config_${moduleNum} {`,
        `    readonly region: "${rng.pick(REGIONS)}";`,
        `    readonly shardCount: ${String(rng.int(4, 64))};`,
        `    readonly maxInFlight: ${String(rng.int(16, 256))};`,
        `    readonly retryJitterMs: ${String(rng.int(75, 450))};`,
        `    readonly leaseTtlMs: ${String(rng.int(3_000, 15_000))};`,
        `}`,
        ``,
    ];

    let charCount = lines.reduce((acc, l) => acc + l.length + 1, 0);
    let fnIdx = 0;

    while (charCount < targetChars) {
        const op = OPERATIONS[(blockIndex + fnIdx) % OPERATIONS.length]!;
        const err = ERROR_CODES[(epochIndex + blockIndex + fnIdx) % ERROR_CODES.length]!;
        const limit = rng.int(128, 4096);
        const timeout = rng.int(500, 9500);
        const tag = `${subsystem}_${moduleNum}_step_${String(fnIdx)}_${rng.hex(4)}`;
        const fnLines = [
            `export async function ${op}_${String(fnIdx)}(`,
            `    cursor: StorageCursor,`,
            `    sink: MetricSink,`,
            `    span: TraceSpan,`,
            `    batchLimit = ${String(limit)},`,
            `): Promise<{ processed: number; nextOffset: number; checksum: string }> {`,
            `    const startedAt = Date.now();`,
            `    const tag = "${tag}";`,
            `    let processed = 0;`,
            `    let nextOffset = cursor.offset;`,
            `    while (processed < batchLimit) {`,
            `        const frame = await cursor.readFrame(nextOffset, ${String(timeout)});`,
            `        if (frame === null) {`,
            `            break;`,
            `        }`,
            `        if (frame.epoch < cursor.minEpoch) {`,
            `            sink.increment("${err}", { tag, region: cursor.region });`,
            `            throw new Error(\`${err}: frame \${frame.id} below watermark in \${tag}\`);`,
            `        }`,
            `        nextOffset = frame.nextOffset;`,
            `        processed += frame.records.length;`,
            `    }`,
            `    span.annotate(tag, { processed, elapsedMs: Date.now() - startedAt, nextOffset });`,
            `    return { processed, nextOffset, checksum: "${rng.hex(12)}" };`,
            `}`,
            ``,
        ];

        for (const line of fnLines) {
            lines.push(line);
            charCount += line.length + 1;
        }

        fnIdx++;
    }

    return { filePath, body: lines.join("\n") };
}

/** Generate one realistic unified diff + CI/load-test diagnostic log (~targetChars). */
function generateSyntheticDiffAndLog(
    rng: SeededRng,
    serviceName: string,
    familyId: TaskFamilyId,
    epochIndex: number,
    blockIndex: number,
    targetChars: number,
): { toolName: string; isError: boolean; text: string } {
    const subsystem = SUBSYSTEMS[(epochIndex * 5 + blockIndex * 3) % SUBSYSTEMS.length]!;
    const commitSha = rng.hex(10);
    const prNum = 410 + epochIndex * 50 + blockIndex;
    const isError = blockIndex % 3 === 1;
    const toolName =
        blockIndex % 3 === 0
            ? "inspect_diff"
            : blockIndex % 3 === 1
              ? "run_ci_suite"
              : "read_telemetry_report";
    const lines: string[] = [
        `[${toolName}] service=${serviceName} family=${familyId} epoch=${String(epochIndex + 1)} block=${String(blockIndex + 1)} pr=#${String(prNum)} commit=${commitSha}`,
        `diff --git a/services/${serviceName}/src/${subsystem}/handler.ts b/services/${serviceName}/src/${subsystem}/handler.ts`,
        `index ${rng.hex(7)}..${rng.hex(7)} 100644`,
        `--- a/services/${serviceName}/src/${subsystem}/handler.ts`,
        `+++ b/services/${serviceName}/src/${subsystem}/handler.ts`,
        `@@ -${String(20 + blockIndex * 3)},9 +${String(20 + blockIndex * 3)},12 @@ export class ${subsystem}Handler {`,
        `-    private readonly batchCap = ${String(rng.int(32, 128))};`,
        `+    private readonly batchCap = ${String(rng.int(129, 512))};`,
        `+    private readonly deadlineMs = ${String(rng.int(1_500, 6_000))};`,
        `+    private readonly tracePrefix = "${subsystem}-${rng.hex(6)}";`,
        ``,
        `--- Test & Load Run Output ---`,
    ];

    let charCount = lines.reduce((acc, l) => acc + l.length + 1, 0);
    let caseIdx = 0;

    while (charCount < targetChars) {
        const region = REGIONS[(blockIndex + caseIdx) % REGIONS.length]!;
        const p50 = rng.int(4, 38);
        const p99 = p50 + rng.int(18, 240);
        const qps = rng.int(420, 4800);
        const errCode = ERROR_CODES[(blockIndex + caseIdx) % ERROR_CODES.length]!;
        const status = isError && caseIdx % 7 === 6 ? "FAIL" : "PASS";
        const line =
            status === "FAIL"
                ? `2026-11-${String(10 + ((epochIndex + caseIdx) % 18)).padStart(2, "0")}T${String(caseIdx % 24).padStart(2, "0")}:${String((caseIdx * 7) % 60).padStart(2, "0")}:14Z [${status}] ${subsystem}.case_${String(blockIndex)}_${String(caseIdx)} region=${region} p50=${String(p50)}ms p99=${String(p99)}ms qps=${String(qps)} err=${errCode} trace=${rng.hex(12)} detail="transient retry budget saturated on shard ${String(caseIdx % 16)} during background replay"`
                : `2026-11-${String(10 + ((epochIndex + caseIdx) % 18)).padStart(2, "0")}T${String(caseIdx % 24).padStart(2, "0")}:${String((caseIdx * 7) % 60).padStart(2, "0")}:09Z [${status}] ${subsystem}.case_${String(blockIndex)}_${String(caseIdx)} region=${region} p50=${String(p50)}ms p99=${String(p99)}ms qps=${String(qps)} checksum=${rng.hex(10)} rows=${String(rng.int(100, 9999))}`;

        lines.push(line);
        charCount += line.length + 1;
        caseIdx++;
    }

    if (isError) {
        lines.push(
            `Summary: ${String(Math.max(1, caseIdx - Math.floor(caseIdx / 7)))} passed, ${String(Math.max(1, Math.floor(caseIdx / 7)))} failed (non-blocking canary artifact ${commitSha}; awaiting follow-up patch).`,
        );
    } else {
        lines.push(
            `Summary: all ${String(caseIdx)} synthetic integration checks passed on ${commitSha}.`,
        );
    }

    return { toolName, isError, text: lines.join("\n") };
}

/**
 * Generate a realistic sequence of background engineering turns (user inspection prompts, assistant
 * analyses, and tool results containing code/diffs/logs) totaling approximately `targetChars`.
 *
 * Uses chunk sizes (~14k–22k chars per turn cycle) large enough to reach 1M tokens (~3.5M chars)
 * in ~160–220 turns without excessive SQLite row overhead while staying well within realistic
 * session turn lengths.
 */
export function generateBackgroundEngineeringTurns(params: {
    readonly rng: SeededRng;
    readonly serviceName: string;
    readonly familyId: TaskFamilyId;
    readonly epochIndex: number;
    readonly startBlockIndex: number;
    readonly targetChars: number;
    readonly phaseLabel: string;
}): { turns: SyntheticTurn[]; nextBlockIndex: number; totalChars: number } {
    const { rng, serviceName, familyId, epochIndex, phaseLabel } = params;
    const turns: SyntheticTurn[] = [];
    let blockIndex = params.startBlockIndex;
    let totalChars = 0;

    // Keep chunk size responsive for both small (~45k) and huge (~1M) trajectories.
    const perBlockArtifactChars = params.targetChars > 400_000 ? 16_000 : 7_500;

    while (totalChars < params.targetChars) {
        const remaining = params.targetChars - totalChars;
        const artifactSize = Math.min(perBlockArtifactChars, Math.max(1_200, remaining - 900));
        const useCode = blockIndex % 2 === 0;
        const subsystem = SUBSYSTEMS[(epochIndex * 3 + blockIndex) % SUBSYSTEMS.length]!;
        const ticket = `ENG-${String(2400 + epochIndex * 200 + blockIndex)}`;

        if (useCode) {
            const code = generateSyntheticCodeArtifact(
                rng,
                serviceName,
                epochIndex,
                blockIndex,
                artifactSize,
            );
            const userMsg = `Reviewing ${ticket} (${phaseLabel}): pull \`${code.filePath}\` and check whether the ${subsystem} worker loop has any watermark or lease edge cases before we touch the main rollout.`;
            const assistantMsg = `Checked \`${code.filePath}\` for ${ticket}. The ${subsystem} loop enforces minimum epoch watermarks and annotates trace spans cleanly; no changes to the core rollout constraints are needed from this module.`;

            turns.push(
                {
                    role: "user",
                    text: userMsg,
                    turnTag: `bg_user_${phaseLabel}_${String(blockIndex)}`,
                },
                {
                    role: "toolResult",
                    toolName: "read_file",
                    isError: false,
                    text: code.body,
                    turnTag: `bg_code_${phaseLabel}_${String(blockIndex)}`,
                },
                {
                    role: "assistant",
                    text: assistantMsg,
                    turnTag: `bg_asst_${phaseLabel}_${String(blockIndex)}`,
                },
            );
            totalChars += userMsg.length + code.body.length + assistantMsg.length;
        } else {
            const diffLog = generateSyntheticDiffAndLog(
                rng,
                serviceName,
                familyId,
                epochIndex,
                blockIndex,
                artifactSize,
            );
            const userMsg = `For ${ticket} (${phaseLabel}), inspect the latest ${subsystem} CI/diff run and note whether any regression affects the active migration plan.`;
            const assistantMsg = diffLog.isError
                ? `Logged the ${subsystem} canary failure trace for ${ticket}. The transient shard replay errors are isolated to background replay stress and do not alter the agreed rollout policy.`
                : `Confirmed ${ticket} ${subsystem} checks passed with healthy p99 latency across regions; proceeding with the remaining checklist items.`;

            turns.push(
                {
                    role: "user",
                    text: userMsg,
                    turnTag: `bg_user_${phaseLabel}_${String(blockIndex)}`,
                },
                {
                    role: "toolResult",
                    toolName: diffLog.toolName,
                    isError: diffLog.isError,
                    text: diffLog.text,
                    turnTag: `bg_log_${phaseLabel}_${String(blockIndex)}`,
                },
                {
                    role: "assistant",
                    text: assistantMsg,
                    turnTag: `bg_asst_${phaseLabel}_${String(blockIndex)}`,
                },
            );
            totalChars += userMsg.length + diffLog.text.length + assistantMsg.length;
        }

        blockIndex++;
    }

    return { turns, nextBlockIndex: blockIndex, totalChars };
}
