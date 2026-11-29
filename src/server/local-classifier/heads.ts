/**
 * Pure TypeScript FP32 forward pass for Pulse Nano's per-task heads
 * (`LayerNorm -> Linear -> SiLU -> Linear`) plus calibrated temperature scaling.
 */
import type { ClassifierAnswer } from "@earendil-works/pi-ai";
import type { LocalHeadName } from "./serialize.ts";

export interface TensorSlice {
    offset: number;
    shape: number[];
    length: number;
}

export interface LocalHeadMeta {
    type: "choice" | "score";
    labels: string[];
    maxLength: number;
    defaultConfidence: number;
    temperature: number;
    normEps: number;
    weights: {
        norm_weight: TensorSlice;
        norm_bias: TensorSlice;
        fc1_weight: TensorSlice;
        fc1_bias: TensorSlice;
        fc2_weight: TensorSlice;
        fc2_bias: TensorSlice;
    };
}

export interface LocalHeadsIndex {
    pooledDim: number;
    hiddenDim: number;
    totalFloats: number;
    heads: Record<LocalHeadName, LocalHeadMeta>;
}

const REQUIRED_HEADS: readonly LocalHeadName[] = [
    "run_outcome",
    "stall_verdict",
    "relay_inbound",
    "relay_outbound",
    "memory_worthy",
    "session_route",
];

function assertSlice(
    slice: unknown,
    expectedShape: readonly number[],
    totalFloats: number,
    label: string,
): void {
    if (typeof slice !== "object" || slice === null) {
        throw new Error(`Invalid heads.json tensor slice: ${label}`);
    }

    const typed = slice as Partial<TensorSlice>;
    const expectedLength = expectedShape.reduce((product, dim) => product * dim, 1);

    if (
        !Number.isInteger(typed.offset) ||
        typed.offset! < 0 ||
        !Number.isInteger(typed.length) ||
        typed.length !== expectedLength ||
        typed.offset! + typed.length! > totalFloats ||
        !Array.isArray(typed.shape) ||
        typed.shape.length !== expectedShape.length ||
        typed.shape.some((dim, index) => dim !== expectedShape[index])
    ) {
        throw new Error(`Invalid heads.json tensor bounds or shape: ${label}`);
    }
}

/** Validate `heads.json` metadata and verify every tensor slice fits inside `heads.fp32.bin`. */
export function validateLocalHeadsIndex(
    heads: unknown,
    totalFloats: number,
): asserts heads is LocalHeadsIndex {
    if (typeof heads !== "object" || heads === null) {
        throw new Error("Invalid heads.json metadata");
    }

    const index = heads as Partial<LocalHeadsIndex>;

    if (
        !Number.isInteger(index.pooledDim) ||
        index.pooledDim! <= 0 ||
        !Number.isInteger(index.hiddenDim) ||
        index.hiddenDim! <= 0 ||
        !Number.isInteger(index.totalFloats) ||
        index.totalFloats! <= 0 ||
        index.totalFloats! > totalFloats ||
        typeof index.heads !== "object" ||
        index.heads === null
    ) {
        throw new Error("Invalid heads.json dimensions");
    }

    for (const name of REQUIRED_HEADS) {
        const head = index.heads[name] as Partial<LocalHeadMeta> | undefined;

        if (
            head === undefined ||
            (head.type !== "choice" && head.type !== "score") ||
            !Array.isArray(head.labels) ||
            !head.labels.every((label) => typeof label === "string" && label.length > 0) ||
            !Number.isInteger(head.maxLength) ||
            head.maxLength! < 4 ||
            !Number.isFinite(head.normEps) ||
            head.normEps! <= 0 ||
            !Number.isFinite(head.temperature) ||
            head.temperature! <= 0 ||
            typeof head.weights !== "object" ||
            head.weights === null
        ) {
            throw new Error(`Invalid heads.json head definition: ${name}`);
        }

        const outDim = head.type === "score" ? 1 : head.labels.length;

        if (outDim < 1) {
            throw new Error(`Invalid heads.json output dimension: ${name}`);
        }

        const fc1 = head.weights.fc1_weight as Partial<TensorSlice> | undefined;
        const headHidden =
            Array.isArray(fc1?.shape) && Number.isInteger(fc1.shape[0]) && fc1.shape[0]! > 0
                ? fc1.shape[0]!
                : index.hiddenDim!;

        assertSlice(
            head.weights.norm_weight,
            [index.pooledDim!],
            totalFloats,
            `${name}.norm_weight`,
        );
        assertSlice(head.weights.norm_bias, [index.pooledDim!], totalFloats, `${name}.norm_bias`);
        assertSlice(
            head.weights.fc1_weight,
            [headHidden, index.pooledDim!],
            totalFloats,
            `${name}.fc1_weight`,
        );
        assertSlice(head.weights.fc1_bias, [headHidden], totalFloats, `${name}.fc1_bias`);
        assertSlice(
            head.weights.fc2_weight,
            [outDim, headHidden],
            totalFloats,
            `${name}.fc2_weight`,
        );
        assertSlice(head.weights.fc2_bias, [outDim], totalFloats, `${name}.fc2_bias`);
    }
}

function sliceOf(blob: Float32Array, meta: TensorSlice): Float32Array {
    return blob.subarray(meta.offset, meta.offset + meta.length);
}

function layerNorm(
    input: Float32Array,
    weight: Float32Array,
    bias: Float32Array,
    eps: number,
): Float32Array {
    const dim = input.length;
    let mean = 0;

    for (let i = 0; i < dim; i += 1) {
        mean += input[i]!;
    }

    mean /= dim;

    let variance = 0;

    for (let i = 0; i < dim; i += 1) {
        const diff = input[i]! - mean;

        variance += diff * diff;
    }

    const invStd = 1 / Math.sqrt(variance / dim + eps);
    const out = new Float32Array(dim);

    for (let i = 0; i < dim; i += 1) {
        out[i] = (input[i]! - mean) * invStd * weight[i]! + bias[i]!;
    }

    return out;
}

function linear(
    input: Float32Array,
    weight: Float32Array,
    bias: Float32Array,
    inDim: number,
    outDim: number,
    silu: boolean,
): Float32Array {
    const out = new Float32Array(outDim);

    for (let o = 0; o < outDim; o += 1) {
        const rowOffset = o * inDim;
        let sum = bias[o]!;

        for (let i = 0; i < inDim; i += 1) {
            sum += weight[rowOffset + i]! * input[i]!;
        }

        out[o] = silu ? sum / (1 + Math.exp(-sum)) : sum;
    }

    return out;
}

/** Evaluate one FP32 specialist head for a single `[2H]` pooled embedding vector. */
export function evaluateLocalHead(
    head: LocalHeadMeta,
    blob: Float32Array,
    pooled: Float32Array,
): ClassifierAnswer {
    const { weights } = head;
    const normed = layerNorm(
        pooled,
        sliceOf(blob, weights.norm_weight),
        sliceOf(blob, weights.norm_bias),
        head.normEps,
    );

    const hiddenDim = weights.fc1_weight.shape[0]!;
    const pooledDim = weights.fc1_weight.shape[1]!;
    const hidden = linear(
        normed,
        sliceOf(blob, weights.fc1_weight),
        sliceOf(blob, weights.fc1_bias),
        pooledDim,
        hiddenDim,
        true,
    );

    const outDim = weights.fc2_weight.shape[0]!;
    const logits = linear(
        hidden,
        sliceOf(blob, weights.fc2_weight),
        sliceOf(blob, weights.fc2_bias),
        hiddenDim,
        outDim,
        false,
    );

    const temp = Math.max(0.05, head.temperature || 1.0);

    if (head.type === "score") {
        const logit = logits[0]!;

        if (!Number.isFinite(logit)) {
            throw new Error("Pulse Nano produced a non-finite score logit");
        }

        const score = 1 / (1 + Math.exp(-logit / temp));

        return {
            type: "score",
            score,
            confidence: Math.abs(score - 0.5) * 2,
        };
    }

    let maxLogit = -Infinity;

    for (let i = 0; i < logits.length; i += 1) {
        const scaled = logits[i]! / temp;

        if (!Number.isFinite(scaled)) {
            throw new Error("Pulse Nano produced a non-finite class logit");
        }

        if (scaled > maxLogit) {
            maxLogit = scaled;
        }
    }

    const exps = new Float64Array(logits.length);
    let denom = 0;

    for (let i = 0; i < logits.length; i += 1) {
        const value = Math.exp(logits[i]! / temp - maxLogit);

        exps[i] = value;
        denom += value;
    }

    let bestIndex = 0;
    let bestProb = -1;
    const probabilities: Record<string, number> = {};

    for (let i = 0; i < head.labels.length; i += 1) {
        const prob = exps[i]! / denom;
        const label = head.labels[i]!;

        probabilities[label] = prob;

        if (prob > bestProb) {
            bestProb = prob;
            bestIndex = i;
        }
    }

    return {
        type: "choice",
        choice: head.labels[bestIndex]!,
        probabilities,
        confidence: bestProb,
    };
}
