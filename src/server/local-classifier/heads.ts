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
        const score = 1 / (1 + Math.exp(-logits[0]! / temp));

        return {
            type: "score",
            score,
            confidence: Math.abs(score - 0.5) * 2,
        };
    }

    let maxLogit = -Infinity;

    for (let i = 0; i < logits.length; i += 1) {
        const scaled = logits[i]! / temp;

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
