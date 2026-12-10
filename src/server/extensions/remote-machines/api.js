// API client and pure display helpers for the Remote Machines browser module.
// All remote values are kept as plain strings (security rule 24).

/** Format a machine's endpoint (`user@host:port` for managed, alias for `user-config`). */
export function formatEndpoint(machine) {
    if (!machine || typeof machine !== "object") {
        return "";
    }

    if (machine.mode === "user-config") {
        return String(machine.host ?? machine.id ?? "");
    }

    const host = String(machine.host ?? "");
    const userPart = machine.user ? `${machine.user}@` : "";
    const portPart = typeof machine.port === "number" && machine.port > 0 ? `:${machine.port}` : "";

    return `${userPart}${host}${portPart}`;
}

/** Suggest a valid lowercase machine id (`^[a-z0-9][a-z0-9-]{0,31}$`) from a display name. */
export function suggestMachineId(name) {
    return String(name ?? "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);
}

/** Format the platform label (`linux x64`, `darwin arm64`, etc.) when known. */
export function formatPlatform(platform) {
    if (!platform || typeof platform !== "object") {
        return "";
    }

    const parts = [platform.platform, platform.arch].filter(
        (part) => typeof part === "string" && part !== "",
    );

    return parts.join(" ");
}

/**
 * Derive the primary status text and tone for a machine row.
 * Text is always self-explanatory without relying on color alone.
 */
export function machineStatus(machine) {
    if (!machine.enabled) {
        return { label: "Off", tone: "muted" };
    }

    if (machine.key === "changed") {
        return { label: "Host key changed", tone: "error" };
    }

    if (machine.key === "none") {
        return { label: "Not accepted yet", tone: "warn" };
    }

    if (typeof machine.unavailable === "string" && machine.unavailable !== "") {
        return { label: machine.unavailable, tone: "warn" };
    }

    const plat = formatPlatform(machine.platform);

    return {
        label: plat !== "" ? `Ready · ${plat}` : "Ready",
        tone: "ok",
    };
}

/** Build the jump route text ("through <name>") when a machine jumps through earlier hops. */
export function jumpRouteLabel(machine, byId) {
    const route = Array.isArray(machine?.route) ? machine.route : [];

    if (route.length <= 1) {
        return "";
    }

    const hops = route.slice(0, -1).map((hopId) => byId.get(hopId)?.name ?? hopId);

    return `through ${hops.join(" → ")}`;
}

/**
 * Return the first jump hop ahead of `machine.id` whose host key is not yet accepted,
 * or null when every jump hop is accepted (or the machine has no jumps).
 */
export function unacceptedJumpHop(machine, byId) {
    const route = Array.isArray(machine?.route) ? machine.route : [];

    for (const hopId of route.slice(0, -1)) {
        const hop = byId.get(hopId);

        if (!hop || hop.key !== "accepted") {
            return {
                id: hopId,
                name: hop?.name ?? hopId,
                key: hop?.key ?? "none",
            };
        }
    }

    return null;
}

/** True when `error` is an AbortError from a cancelled request. */
export function isAbortError(error) {
    if (!error || typeof error !== "object") {
        return false;
    }

    return error.name === "AbortError";
}

/** Format an error message safely as plain text. */
export function errorMessage(error) {
    if (error instanceof Error) {
        return error.message || "Request failed.";
    }

    return String(error ?? "Request failed.");
}

/** Copy plain text to the clipboard without throwing. */
export async function copyToClipboard(text) {
    if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
    ) {
        try {
            await navigator.clipboard.writeText(text);

            return true;
        } catch {
            // Fall through to legacy textarea fallback if available.
        }
    }

    if (typeof document === "undefined" || !document.body) {
        return false;
    }

    try {
        const area = document.createElement("textarea");

        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        const copied = document.execCommand("copy");

        document.body.removeChild(area);

        return copied;
    } catch {
        return false;
    }
}

/** Format a session count in plain English. */
export function formatSessionCount(count) {
    const n = typeof count === "number" && Number.isFinite(count) ? count : 0;

    return n === 1 ? "1 session" : `${n} sessions`;
}

/** Parse an audit timestamp (epoch milliseconds or ISO string) into epoch milliseconds, or null. */
export function parseTimestampMs(at) {
    if (typeof at === "number" && Number.isFinite(at)) {
        return at;
    }

    if (typeof at === "string" && at.trim() !== "") {
        const parsed = Date.parse(at);

        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }

    return null;
}

/** Format an audit timestamp using `pocket.formatAgo` when available. */
export function formatTimestamp(at, pocket) {
    const ms = parseTimestampMs(at);

    if (ms === null) {
        return "";
    }

    if (typeof pocket?.formatAgo === "function") {
        return pocket.formatAgo(ms);
    }

    try {
        return new Date(ms).toLocaleString();
    } catch {
        return String(at);
    }
}

/** Full localized timestamp string for a `title` tooltip on an audit time. */
export function formatFullTimestamp(at) {
    const ms = parseTimestampMs(at);

    if (ms === null) {
        return "";
    }

    try {
        return new Date(ms).toLocaleString();
    } catch {
        return String(at);
    }
}

/** Human-readable heading for a `POST machines/:id/test` failure kind. */
export function testFailureHeading(kind) {
    switch (kind) {
        case "host-key-unknown":
            return "Host key not accepted";
        case "host-key-changed":
            return "Host key changed";
        case "tailscale-check":
            return "Tailscale SSH check required";
        case "auth":
            return "Authentication failed";
        case "network":
            return "Could not reach machine";
        default:
            return "Connection test failed";
    }
}

/** Build typed route wrappers bound to `pocket.api`. */
export function createMachinesApi(pocket) {
    const opt = (method, signal) => {
        const options = {};

        if (method !== undefined) {
            options.method = method;
        }

        if (signal !== undefined) {
            options.signal = signal;
        }

        return Object.keys(options).length > 0 ? options : undefined;
    };

    return {
        listMachines(signal) {
            return pocket.api("machines", undefined, opt(undefined, signal));
        },
        addMachine(body, signal) {
            return pocket.api("machines", body, opt("POST", signal));
        },
        updateMachine(id, patch, signal) {
            return pocket.api(`machines/${encodeURIComponent(id)}`, patch, opt("PUT", signal));
        },
        setEnabled(id, on, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/enabled`,
                { on },
                opt("POST", signal),
            );
        },
        scanHostKey(id, signal) {
            return pocket.api(`machines/${encodeURIComponent(id)}/scan`, {}, opt("POST", signal));
        },
        acceptHostKey(id, token, signal) {
            // Security rule 3: accept sends only the one-use scan token.
            return pocket.api(
                `machines/${encodeURIComponent(id)}/accept`,
                { token },
                opt("POST", signal),
            );
        },
        lookupKnownHosts(id, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/known-hosts`,
                {},
                opt("POST", signal),
            );
        },
        inspectCertAuthority(id, line, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/ca`,
                { line },
                opt("POST", signal),
            );
        },
        acceptCertAuthority(id, token, signal) {
            // Security rule 3: CA accept sends only the one-use review token.
            return pocket.api(
                `machines/${encodeURIComponent(id)}/ca/accept`,
                { token },
                opt("POST", signal),
            );
        },
        forgetHostKey(id, signal) {
            return pocket.api(`machines/${encodeURIComponent(id)}/forget`, {}, opt("POST", signal));
        },
        testMachine(id, signal) {
            return pocket.api(`machines/${encodeURIComponent(id)}/test`, {}, opt("POST", signal));
        },
        previewLoopbackPort(id, port, confirmed, request, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/loopback-preview`,
                { port, confirmed, request },
                opt("POST", signal),
            );
        },
        openTerminal(id, body, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/terminal/open`,
                body,
                opt("POST", signal),
            );
        },
        readTerminal(id, body, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/terminal/read`,
                body,
                opt("POST", signal),
            );
        },
        sendTerminalInput(id, body, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/terminal/input`,
                body,
                opt("POST", signal),
            );
        },
        resizeTerminal(id, body, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/terminal/resize`,
                body,
                opt("POST", signal),
            );
        },
        closeTerminal(id, body, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/terminal/close`,
                body,
                opt("POST", signal),
            );
        },
        listFolders(id, path, signal) {
            const query =
                typeof path === "string" && path !== "" ? `?path=${encodeURIComponent(path)}` : "";

            return pocket.api(
                `machines/${encodeURIComponent(id)}/folders${query}`,
                undefined,
                opt(undefined, signal),
            );
        },
        startSession(id, path, title, signal) {
            const body =
                typeof title === "string" && title.trim() !== ""
                    ? { path, title: title.trim() }
                    : { path };

            return pocket.api(
                `machines/${encodeURIComponent(id)}/sessions`,
                body,
                opt("POST", signal),
            );
        },
        removeMachine(id, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}`,
                undefined,
                opt("DELETE", signal),
            );
        },
        importAlias(alias, signal) {
            return pocket.api("import", { alias }, opt("POST", signal));
        },
        listAudit(id, limit, signal) {
            const params = new URLSearchParams();

            if (id) {
                params.set("machine", id);
            }

            if (typeof limit === "number" && limit > 0) {
                params.set("limit", String(limit));
            }

            return pocket.api(`audit?${params.toString()}`, undefined, opt(undefined, signal));
        },
        listMcpServers(id, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/mcp`,
                undefined,
                opt(undefined, signal),
            );
        },
        addMcpServer(id, body, signal) {
            return pocket.api(`machines/${encodeURIComponent(id)}/mcp`, body, opt("POST", signal));
        },
        updateMcpServer(id, serverId, patch, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/mcp/${encodeURIComponent(serverId)}`,
                patch,
                opt("PUT", signal),
            );
        },
        removeMcpServer(id, serverId, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/mcp/${encodeURIComponent(serverId)}`,
                undefined,
                opt("DELETE", signal),
            );
        },
        listDetachedJobs(id, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/jobs`,
                undefined,
                opt(undefined, signal),
            );
        },
        addDetachedJob(id, body, signal) {
            return pocket.api(`machines/${encodeURIComponent(id)}/jobs`, body, opt("POST", signal));
        },
        removeDetachedJob(id, jobId, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}`,
                undefined,
                opt("DELETE", signal),
            );
        },
        checkDetachedJobStatus(id, jobId, body, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/status`,
                body,
                opt("POST", signal),
            );
        },
        startDetachedJob(id, jobId, body, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/start`,
                body,
                opt("POST", signal),
            );
        },
        stopDetachedJob(id, jobId, body, signal) {
            return pocket.api(
                `machines/${encodeURIComponent(id)}/jobs/${encodeURIComponent(jobId)}/stop`,
                body,
                opt("POST", signal),
            );
        },
    };
}
