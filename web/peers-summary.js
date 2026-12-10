// Pure, zero-DOM peer grant summary wording and bounded auto-probe outcome classification.
// Shared across Machines cards, Offer preview, Confirmation cards, Connect flow, and tests.

/** Format a USD spend value cleanly without ever confusing null/unavailable with `$0.00`. */
export function formatUsd(amount) {
    if (typeof amount !== "number" || !Number.isFinite(amount)) {
        return "—";
    }

    return `$${amount.toFixed(2)}`;
}

export function describeAgentScopes(
    scopesOrCeiling,
    { emptyLabel = "list/read only as scoped (no worker mutations granted)" } = {},
) {
    const scopes = Array.isArray(scopesOrCeiling)
        ? scopesOrCeiling
        : Array.isArray(scopesOrCeiling?.scopes)
          ? scopesOrCeiling.scopes
          : [];
    const workerOps = [];

    if (scopes.includes("start")) {
        workerOps.push("started");
    }

    if (scopes.includes("message")) {
        workerOps.push("messaged");
    }

    if (scopes.includes("stop")) {
        workerOps.push("stopped", "archived");
    }

    if (workerOps.length > 0) {
        return `own workers can be ${workerOps.join(", ")} as scoped`;
    }

    return emptyLabel;
}

function analyzePeerCeiling(ceiling) {
    const scopes = Array.isArray(ceiling?.scopes) ? ceiling.scopes : [];
    const hasList = scopes.includes("list");
    const hasRead = scopes.includes("read");
    const hasStart = scopes.includes("start");
    const hasMessage = scopes.includes("message");
    const hasStop = scopes.includes("stop");
    const hasApprove = scopes.includes("approve");
    const isSandboxOnly = ceiling?.sandboxOnly === true;
    const hasWorktree = !isSandboxOnly && hasStart && ceiling?.allowWorktree === true;
    const hasTransfer = !isSandboxOnly && hasStart && ceiling?.allowTransfer === true;
    const hasAgents = ceiling?.allowAgents === true;
    const reach = ceiling?.reach === "all" ? "all" : "own";
    const canMutate = hasStart || hasMessage || hasStop || hasApprove || hasWorktree || hasTransfer;
    const canRunShell = (hasStart || hasMessage) && !isSandboxOnly;

    return {
        hasList,
        hasRead,
        hasStart,
        hasMessage,
        hasStop,
        hasApprove,
        isSandboxOnly,
        hasWorktree,
        hasTransfer,
        hasAgents,
        reach,
        canMutate,
        canRunShell,
    };
}

/**
 * Compact, grant-truthful access line for machine cards. Derived strictly from actual ceiling
 * fields (never preset titles) so stop/archive, owner approvals, or other mutating grants are
 * never mislabeled as read-only and agents are never implied to approve Lancet Guard requests.
 */
export function formatPeerGrantCardLine(ceiling, { agentsEnabled } = {}) {
    if (!ceiling) {
        return "";
    }

    const g = analyzePeerCeiling(ceiling);
    const parts = [];
    let approvalMentioned = false;

    if (g.isSandboxOnly) {
        if (g.hasStart && g.hasMessage && g.hasStop) {
            parts.push("Offline sandbox only");
        } else if (g.hasStart && g.hasMessage) {
            parts.push("Offline sandbox: start & message");
        } else if (g.hasStart) {
            parts.push(
                g.hasStop ? "Offline sandbox: start, stop & archive" : "Offline sandbox: start",
            );
        } else if (g.hasMessage) {
            parts.push(
                g.hasStop ? "Offline sandbox: message, stop & archive" : "Offline sandbox: message",
            );
        } else if (g.hasStop) {
            parts.push("Offline sandbox: stop & archive");
        } else if (g.hasApprove) {
            parts.push("Offline sandbox: owner approvals");
            approvalMentioned = true;
        } else if (g.hasList || g.hasRead) {
            parts.push("Offline sandbox: read-only");
        } else {
            parts.push("Offline sandbox: no permissions");
        }
    } else if (g.hasStart && g.hasMessage && g.hasStop) {
        if (g.reach === "all") {
            parts.push(
                g.hasList || g.hasRead ? "View, start & steer sessions" : "Start & steer sessions",
            );
        } else {
            parts.push("Start & steer own sessions");
        }
    } else if (g.hasStart && g.hasMessage) {
        if (g.reach === "all") {
            parts.push(
                g.hasList || g.hasRead
                    ? "View, start & message sessions"
                    : "Start & message sessions",
            );
        } else {
            parts.push("Start & message own sessions");
        }
    } else if (g.hasStart) {
        const verb =
            g.reach === "all" && (g.hasList || g.hasRead)
                ? g.hasStop
                    ? "View, start, stop & archive"
                    : "View & start"
                : g.hasStop
                  ? "Start, stop & archive"
                  : "Start";

        parts.push(g.reach === "all" ? `${verb} sessions` : `${verb} own sessions`);
    } else if (g.hasMessage) {
        const verb =
            g.reach === "all" && (g.hasList || g.hasRead)
                ? g.hasStop
                    ? "View, message, stop & archive"
                    : "View & message"
                : g.hasStop
                  ? "Message, stop & archive"
                  : "Message";

        parts.push(g.reach === "all" ? `${verb} sessions` : `${verb} own sessions`);
    } else if (g.hasStop) {
        const verb = g.hasList || g.hasRead ? "View, stop & archive" : "Stop & archive";

        parts.push(g.reach === "all" ? `${verb} sessions` : `${verb} own sessions`);
    } else if (g.hasApprove) {
        if (g.hasList || g.hasRead) {
            parts.push(
                g.reach === "all"
                    ? "View sessions · Owner approvals"
                    : "View own sessions · Owner approvals",
            );
        } else {
            parts.push("Owner approvals only");
        }

        approvalMentioned = true;
    } else if (g.hasList || g.hasRead) {
        parts.push(g.reach === "all" ? "Read-only" : "Read-only (own sessions)");
    } else {
        parts.push("No session permissions");
    }

    if (g.hasApprove && !approvalMentioned) {
        parts.push("Owner approvals");
    }

    if (g.hasAgents) {
        const noApproveNote = g.hasApprove ? " (no approvals)" : "";

        if (agentsEnabled === undefined) {
            parts.push(`Agents allowed${noApproveNote}`);
        } else {
            parts.push(agentsEnabled ? `Agents on${noApproveNote}` : "Agents off");
        }
    }

    if (ceiling.maxSpendUsd !== null && ceiling.maxSpendUsd !== undefined) {
        parts.push(`cap ${formatUsd(ceiling.maxSpendUsd)}`);
    }

    return parts.join(" · ");
}

/**
 * Shared plain-spoken trust summary for offer preview, B-side fingerprint confirmation, and A-side
 * pairing verification. Derived strictly from actual ceiling fields so every mutating capability
 * (start, message, stop/archive, owner-only approvals, worktrees, transfer, sandbox) is stated
 * accurately without implying agents can approve guards or that a folder confines shell tools.
 */
export function formatPeerGrantSummary(ceiling, machineName, { includeExtras = true } = {}) {
    if (!ceiling) {
        return "";
    }

    const g = analyzePeerCeiling(ceiling);
    const target =
        g.reach === "all"
            ? `sessions on ${machineName}`
            : `sessions this link creates on ${machineName}`;
    let primary = "";
    let approvalMentioned = false;

    if (g.isSandboxOnly) {
        if (g.hasStart && g.hasMessage && g.hasStop) {
            primary = `Start and steer sessions in an empty offline Gondolin sandbox on ${machineName} (no host folders)`;
        } else if (g.hasStart && g.hasMessage) {
            primary = `Start and message sessions in an empty offline Gondolin sandbox on ${machineName} (no host folders)`;
        } else if (g.hasStart) {
            primary = `Start${g.hasStop ? ", stop, and archive" : ""} sessions in an empty offline Gondolin sandbox on ${machineName} (no host folders)`;
        } else if (g.hasMessage) {
            primary = `Message${g.hasStop ? ", stop, and archive" : ""} sessions in an empty offline Gondolin sandbox on ${machineName} (no host folders)`;
        } else if (g.hasStop) {
            primary = `${g.hasList || g.hasRead ? "View, stop, and archive" : "Stop and archive"} sandbox sessions on ${machineName}`;
        } else if (g.hasApprove) {
            primary = `${g.hasList || g.hasRead ? "View sandbox sessions and answer" : "Answer"} owner-only Lancet Guard approvals on ${machineName}`;
            approvalMentioned = true;
        } else if (g.hasList || g.hasRead) {
            primary = `Read-only access to sandbox sessions on ${machineName}`;
        } else {
            primary = `No session permissions on ${machineName}`;
        }
    } else if (g.hasStart && g.hasMessage && g.hasStop) {
        primary =
            g.reach === "all"
                ? `${g.hasList || g.hasRead ? "View, start, and steer" : "Start and steer"} ${target}`
                : `Start and steer ${target}`;
    } else if (g.hasStart && g.hasMessage) {
        primary =
            g.reach === "all"
                ? `${g.hasList || g.hasRead ? "View, start, and message" : "Start and message"} ${target}`
                : `Start and message ${target}`;
    } else if (g.hasStart) {
        const prefix =
            g.reach === "all" && (g.hasList || g.hasRead)
                ? g.hasStop
                    ? "View, start, stop, and archive"
                    : "View and start"
                : g.hasStop
                  ? "Start, stop, and archive"
                  : "Start";

        primary = `${prefix} ${target}`;
    } else if (g.hasMessage) {
        const prefix =
            g.reach === "all" && (g.hasList || g.hasRead)
                ? g.hasStop
                    ? "View, message, stop, and archive"
                    : "View and message"
                : g.hasStop
                  ? "Message, stop, and archive"
                  : "Message";

        primary = `${prefix} ${target}`;
    } else if (g.hasStop) {
        primary = `${g.hasList || g.hasRead ? "View, stop, and archive" : "Stop and archive"} ${target}`;
    } else if (g.hasApprove) {
        primary =
            g.hasList || g.hasRead
                ? `View ${target} and answer owner-only Lancet Guard approvals for this link's sessions`
                : `Answer owner-only Lancet Guard approvals for this link's sessions on ${machineName}`;
        approvalMentioned = true;
    } else if (g.hasList || g.hasRead) {
        primary =
            g.reach === "all"
                ? `Read-only access to ordinary sessions on ${machineName}`
                : `Read-only access to sessions this link creates on ${machineName}`;
    } else {
        primary = `No session permissions on ${machineName}`;
    }

    let agentNote = "";

    if (g.hasAgents) {
        if (g.hasStart || g.hasMessage) {
            agentNote = " (including from your agents on the paired machine)";
        } else if (g.hasStop) {
            agentNote = " (agents can only stop or archive their own workers)";
        } else if (g.hasList || g.hasRead) {
            agentNote = " (including from eligible owner-only agents on the paired machine)";
        }
    } else if (g.canMutate || g.hasList || g.hasRead) {
        agentNote = " (people only)";
    }

    const sentences = [`${primary}${agentNote}.`];

    if (g.hasApprove && !approvalMentioned) {
        sentences.push(
            "Human owner can also answer Lancet Guard approvals for this link's sessions (agents never approve).",
        );
    } else if (g.hasApprove && approvalMentioned && g.hasAgents) {
        sentences.push("Agents never approve Lancet Guard requests.");
    }

    if (includeExtras) {
        if (g.hasTransfer && g.hasWorktree) {
            sentences.push("Includes owner-only Session move + isolated Git worktrees.");
        } else if (g.hasTransfer) {
            sentences.push("Includes owner-only Session move.");
        } else if (g.hasWorktree) {
            sentences.push("Includes isolated Git worktrees.");
        }
    }

    if (g.canRunShell) {
        sentences.push(
            "Remote sessions can run shell commands and tools as your account on this machine — not a filesystem sandbox.",
        );
    }

    return sentences.join(" ");
}

// ─── Bounded auto-probe classification & backoff constants ──────────────────────

export const PEER_AUTO_PROBE_DEADLINE_MS = 15 * 60_000;
export const PEER_AUTO_PROBE_PENDING_DELAYS_MS = [1000, 1500, 2000, 2500, 3000, 4000, 5000];
export const PEER_AUTO_PROBE_TRANSIENT_DELAYS_MS = [1500, 2500, 4000, 6000, 8000, 10000];
export const PEER_AUTO_PROBE_MAX_ATTEMPTS = 60;
export const PEER_AUTO_PROBE_MAX_TRANSIENT_ERRORS = 8;

const TERMINAL_TRUST_ERROR_CODES = new Set([
    "FINGERPRINT_MISMATCH",
    "PEER_ID_MISMATCH",
    "INVALID_SIGNATURE",
    "UNVERIFIED_RESPONSE",
    "RESPONSE_MISMATCH",
    "TLS_TUNNEL_OPT_IN_REQUIRED",
    "DOWNGRADE_FORBIDDEN",
    "HTTP_FORBIDDEN",
    "REDIRECT_FORBIDDEN",
]);

const TERMINAL_PROTOCOL_ERROR_CODES = new Set([
    ...TERMINAL_TRUST_ERROR_CODES,
    "PAIRING_REJECTED",
    "LINK_NOT_FOUND",
    "LINK_EXPIRED",
    "PEERS_DISABLED",
    "IDENTITY_NOT_FOUND",
    "IDENTITY_DAMAGED",
    "STORAGE_DAMAGED",
    "INVALID_INPUT",
    "INVALID_ENDPOINT",
]);

const TRANSIENT_ERROR_CODES = new Set([
    "TRANSPORT_TIMEOUT",
    "TRANSPORT_ERROR",
    "TRANSPORT_ABORTED",
    "RATE_LIMITED",
]);

/** Classify a JSON probe response into ready, pending, transient retry, or terminal stop. */
export function classifyAutoProbeResult(res, peerName = "Peer") {
    if (res?.ok === true) {
        return { kind: "ready" };
    }

    if (res?.outcome === "awaiting_peer_confirmation") {
        return { kind: "pending" };
    }

    if (res?.outcome === "rejected") {
        if (res.signed === true && res.code === "PAIRING_REJECTED") {
            return {
                kind: "declined",
                message: res.message || `${peerName}'s owner declined this pairing request.`,
            };
        }

        if (
            res.code === "RATE_LIMITED" ||
            (res.status === 503 && typeof res.retryAfterMs === "number")
        ) {
            return {
                kind: "transient",
                retryAfterMs: typeof res.retryAfterMs === "number" ? res.retryAfterMs : undefined,
                message: `${peerName} is temporarily busy — retrying automatically…`,
            };
        }

        return {
            kind: "terminal_rejected",
            message: res.message || `${peerName} rejected this connection check.`,
        };
    }

    if (res?.outcome === "unreachable") {
        return {
            kind: "transient",
            message: `Temporary connection issue reaching ${peerName} — retrying automatically…`,
        };
    }

    if (res?.outcome === "unverified_response") {
        return {
            kind: "terminal_trust_error",
            message:
                res.message ||
                `${peerName} failed identity or signature verification. Auto-check stopped.`,
        };
    }

    return {
        kind: "terminal_error",
        message: res?.message || `Could not verify ${peerName}.`,
    };
}

/** Classify a thrown probe fetch/API error into aborted, transient retry, or terminal stop. */
export function classifyAutoProbeError(err, peerName = "Peer") {
    if (err?.name === "AbortError") {
        return { kind: "aborted" };
    }

    const code = typeof err?.code === "string" ? err.code : "";
    const status = typeof err?.status === "number" ? err.status : undefined;
    const rawMessage = err instanceof Error ? err.message : String(err ?? "");

    if (TERMINAL_TRUST_ERROR_CODES.has(code)) {
        return {
            kind: "terminal_trust_error",
            message: rawMessage || `${peerName} failed identity or trust verification.`,
        };
    }

    if (
        TERMINAL_PROTOCOL_ERROR_CODES.has(code) ||
        status === 400 ||
        status === 401 ||
        status === 403 ||
        status === 404 ||
        status === 409
    ) {
        return {
            kind: "terminal_error",
            message: rawMessage || `Could not verify ${peerName}.`,
        };
    }

    if (
        TRANSIENT_ERROR_CODES.has(code) ||
        status === 0 ||
        status === 429 ||
        status === 502 ||
        status === 503 ||
        status === 504 ||
        err instanceof TypeError
    ) {
        return {
            kind: "transient",
            message: `Connection check hiccuped (${rawMessage || "network error"}) — retrying automatically…`,
        };
    }

    return {
        kind: "terminal_error",
        message: rawMessage || `Could not verify ${peerName}.`,
    };
}
