// Types for web/peers-summary.js (shared grant summaries and auto-probe classification).
export interface PeerCeilingSummaryInput {
    readonly scopes?: readonly string[];
    readonly reach?: string;
    readonly sandboxOnly?: boolean;
    readonly allowAgents?: boolean;
    readonly allowWorktree?: boolean;
    readonly allowTransfer?: boolean;
    readonly folders?: readonly string[];
    readonly maxSpendUsd?: number | null;
}

export declare function formatUsd(amount: number | null | undefined): string;

export declare function describeAgentScopes(
    scopesOrCeiling: readonly string[] | PeerCeilingSummaryInput | null | undefined,
    options?: { readonly emptyLabel?: string },
): string;

export declare function formatPeerGrantCardLine(
    ceiling: PeerCeilingSummaryInput | null | undefined,
    options?: { readonly agentsEnabled?: boolean },
): string;

export declare function formatPeerGrantSummary(
    ceiling: PeerCeilingSummaryInput | null | undefined,
    machineName: string,
    options?: { readonly includeExtras?: boolean },
): string;

export declare const PEER_AUTO_PROBE_DEADLINE_MS: number;
export declare const PEER_AUTO_PROBE_PENDING_DELAYS_MS: readonly number[];
export declare const PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS: readonly number[];
export declare const PEER_AUTO_PROBE_MAX_ATTEMPTS: number;
export declare const PEER_AUTO_PROBE_MAX_TRANSIENT_ERRORS: number;

export type AutoProbeClassification =
    | { readonly kind: "ready" }
    | { readonly kind: "pending" }
    | { readonly kind: "aborted" }
    | { readonly kind: "transient"; readonly message: string; readonly retryAfterMs?: number }
    | { readonly kind: "declined"; readonly message: string }
    | { readonly kind: "terminal_rejected"; readonly message: string }
    | { readonly kind: "terminal_trust_error"; readonly message: string }
    | { readonly kind: "terminal_error"; readonly message: string };

export declare function classifyAutoProbeResult(
    res: {
        readonly ok?: boolean;
        readonly outcome?: string;
        readonly signed?: boolean;
        readonly status?: number;
        readonly code?: string;
        readonly message?: string;
        readonly retryAfterMs?: number;
    } | null,
    peerName?: string,
): AutoProbeClassification;

export declare function classifyAutoProbeError(
    err: unknown,
    peerName?: string,
): AutoProbeClassification;
