/**
 * Pure server-side helpers for computing safe, honest local defaults for pairing offers on B.
 *
 * Security invariants:
 * - Never leaks B's local paths across `/peer/v1/*`: `pairingDefaults` is returned strictly on
 *   owner-only `GET /api/peers` so B's owner can review what local workspace and models are offered.
 * - Never auto-shares the user's home directory or filesystem root as a default folder.
 * - Never defaults a clean multi-model profile without `subagentModels` or a chosen local default
 *   model to an unbounded grant of every catalog model.
 * - Never recommends a loopback `http://` address as a remote peer endpoint.
 */
import { realpathSync } from "node:fs";
import { basename, parse } from "node:path";
import { normalizePeerEndpoint, type PeerEndpointTransport } from "./endpoint.ts";
import { resolveCanonicalPeerLocalDir, snapshotDefaultPeerModels } from "./fence.ts";
import { FORBIDDEN_PEER_TEXT, MAX_DISPLAY_NAME_LENGTH, validatePeerDisplayName } from "./limits.ts";

export type DefaultPeerFolderResult =
    | {
          readonly available: true;
          readonly label: string;
          readonly path: string;
      }
    | {
          readonly available: false;
          readonly reason: "home_directory" | "filesystem_root" | "unavailable";
      };

export type DefaultPeerModelSource =
    "subagent_models" | "default_model" | "single_available" | "unset" | "no_models";

export interface DefaultPeerModelPolicy {
    readonly source: DefaultPeerModelSource;
    readonly models: readonly string[];
}

export interface DefaultPeerEndpoint {
    readonly url: string;
    readonly source: "configured" | "discovered" | "direct-tailnet";
    readonly transportMode: PeerEndpointTransport;
    readonly accessMode: string | null;
    readonly accessLabel: string | null;
    readonly tlsTerminatingTunnel: string | null;
}

export interface DeriveDefaultPeerFolderInput {
    readonly defaultCwd: string | undefined;
    readonly homeDir: string;
    readonly isWorkspaceUri: (path: string) => boolean;
    readonly checkLocalDirectory: (path: string) => string;
}

function safeFolderLabelForDir(canonicalDir: string): string {
    const rawBase = basename(canonicalDir).trim();

    if (rawBase !== "") {
        try {
            return validatePeerDisplayName(rawBase, "Folder label");
        } catch {
            const cleaned = rawBase
                .replace(FORBIDDEN_PEER_TEXT, "")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, MAX_DISPLAY_NAME_LENGTH)
                .trim();

            if (cleaned !== "") {
                try {
                    return validatePeerDisplayName(cleaned, "Folder label");
                } catch {
                    // Fall back to safe static label below.
                }
            }
        }
    }

    return "Workspace";
}

function safeRealpath(dir: string): string {
    try {
        return realpathSync(dir);
    } catch {
        return dir;
    }
}

/**
 * Derive a safe default folder binding from B's existing `defaultCwd` when no custom folders are
 * configured yet. Refuses workspace URIs, inaccessible paths, filesystem roots, and `$HOME`.
 */
export function deriveDefaultPeerFolder(
    input: DeriveDefaultPeerFolderInput,
): DefaultPeerFolderResult {
    let canonical: string;

    try {
        canonical = resolveCanonicalPeerLocalDir(input.defaultCwd, {
            isWorkspaceUri: input.isWorkspaceUri,
            checkLocalDirectory: input.checkLocalDirectory,
        });
    } catch {
        return Object.freeze({ available: false, reason: "unavailable" });
    }

    if (canonical === parse(canonical).root) {
        return Object.freeze({ available: false, reason: "filesystem_root" });
    }

    const canonicalHome = safeRealpath(input.homeDir);

    if (canonical === canonicalHome) {
        return Object.freeze({ available: false, reason: "home_directory" });
    }

    return Object.freeze({
        available: true,
        label: safeFolderLabelForDir(canonical),
        path: canonical,
    });
}

export interface ResolveDefaultPeerModelPolicyInput {
    readonly subagentModels: readonly string[];
    readonly localDefaultModel: string | undefined;
    readonly availableModelIds: readonly string[];
}

/**
 * Compute B's bounded default model set for a new pairing offer without silently granting every
 * model in the catalog on a clean profile:
 * 1. If `subagentModels` is configured, honor that exact list.
 * 2. Else if B has a chosen local default model (`config.defaultModel`, project default,
 *    `config.lastModel`, or Pi global default) that is signed in, offer only that single model.
 * 3. Else if exactly one model is signed in on B, offer that single model.
 * 4. Else (multiple signed-in models with no local worker/default choice), return `[]` with
 *    `source: "unset"` so the owner makes an explicit bounded choice instead of an unbounded grant.
 */
export function resolveDefaultPeerModelPolicy(
    input: ResolveDefaultPeerModelPolicyInput,
): DefaultPeerModelPolicy {
    const available = new Set(snapshotDefaultPeerModels(input.availableModelIds));
    const configuredSubagents = snapshotDefaultPeerModels(input.subagentModels);

    if (configuredSubagents.length > 0) {
        return Object.freeze({
            source: "subagent_models",
            models: configuredSubagents,
        });
    }

    if (input.localDefaultModel !== undefined) {
        const chosen = snapshotDefaultPeerModels([input.localDefaultModel])[0];

        if (chosen !== undefined && available.has(chosen)) {
            return Object.freeze({
                source: "default_model",
                models: Object.freeze([chosen]),
            });
        }
    }

    if (available.size === 1) {
        return Object.freeze({
            source: "single_available",
            models: Object.freeze([[...available][0]!]),
        });
    }

    if (available.size > 1) {
        return Object.freeze({
            source: "unset",
            models: Object.freeze([]),
        });
    }

    return Object.freeze({
        source: "no_models",
        models: Object.freeze([]),
    });
}

/**
 * Reuse an owner-configured non-loopback HTTPS endpoint (e.g. Tailscale Serve) when the server
 * knows one. Never returns a loopback or plain HTTP address as a ready remote endpoint.
 */
export function resolveDefaultPeerEndpoint(
    access: { readonly mode?: string; readonly label?: string; readonly url?: string } | undefined,
): DefaultPeerEndpoint | null {
    if (typeof access?.url !== "string" || access.url.trim() === "") {
        return null;
    }

    try {
        const normalized = normalizePeerEndpoint(access.url, {
            allowLoopbackHttp: false,
            allowTlsTerminatingTunnel: true,
        });

        if (normalized.protocol !== "https:" || normalized.isLoopback) {
            return null;
        }

        return Object.freeze({
            url: normalized.url,
            source: "configured",
            transportMode: "https",
            accessMode: typeof access.mode === "string" ? access.mode : null,
            accessLabel: typeof access.label === "string" ? access.label : null,
            tlsTerminatingTunnel: normalized.tlsTerminatingTunnel ?? null,
        });
    } catch {
        return null;
    }
}
