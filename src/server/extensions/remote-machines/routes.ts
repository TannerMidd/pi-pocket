/**
 * Owner-only HTTP routes under `/api/x/remote-machines/` for Pi Pockets bookmarks and SSH remote
 * machines (list, add/edit, enable/disable, host-key scan/accept/forget, test connection, folder
 * browser, session start, remove with `authorized_keys` public line, and SSH config import).
 */
import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import {
    awaitWithContext,
    BACKGROUND_CONTEXT,
    withAbortSignal,
} from "@earendil-works/chord/context";
import { HttpError } from "../../errors.ts";
import type { ExtensionWeb } from "../../host.ts";
import { formatAddress, parseAddress, RemoteAddressError } from "./address.ts";
import {
    HostKeyChangedError,
    HostKeyUnknownError,
    hostKeyAlias,
    TailscaleCheckRequiredError,
} from "./connections.ts";
import { type DetachedJobsRunner, registerDetachedJobsRoutes } from "./detached-jobs-route.ts";
import {
    type LoopbackPreviewRunner,
    registerLoopbackPreviewRoute,
} from "./loopback-preview-route.ts";
import { registerTerminalRoutes, type RemoteTerminalRunner } from "./terminal-route.ts";
import { POCKET_ID, PocketList, PocketListError } from "./pockets.ts";
import {
    type AddMachineInput,
    type AddMcpServerInput,
    jumpPathRefusalReason,
    MachineRegistryError,
    MCP_SERVER_ID,
    REMOTE_MCP_OWNER_WARNING,
    type StoredMachine,
    type UpdateMachinePatch,
    type UpdateMcpServerPatch,
} from "./registry.ts";
import { type RemoteMachinesRuntime, validateAndFormatRemotePath } from "./runtime.ts";
import { jumpAllowed, MACHINE_ID, routeOf as computeRouteOf } from "./ssh-config.ts";
import {
    fingerprintCheckCommand,
    fingerprintsForKnownHosts,
    importSshConfig,
    inspectCertAuthorityLine,
    lookupUserKnownHosts,
    parseFingerprints,
    type SshVersionInfo,
} from "./ssh-tools.ts";
import {
    TAILSCALE_CHECK_TEST_REASON,
    TAILSCALE_CHECK_UNAVAILABLE_REASON,
    validateTailscaleCheckUrl,
} from "./tailscale-check.ts";

const SCAN_TOKEN_TTL_MS = 10 * 60_000;
const MAX_PENDING_SCANS = 200;
const MAX_FOLDER_ENTRIES = 500;
const MAX_FOLDER_SCAN_ENTRIES = 10_000;
const FOLDER_READ_PAGE_SIZE = 1_000;
const MAX_AUTHORIZED_KEY_BYTES = 16 * 1024;
const UNSAFE_FOLDER_NAME_CHARS = /[\\/\0]/;
const TEST_AUTH_CHANGED_ERROR = "Owner authorization changed. Sign in again and retry.";
const TEST_STATE_CHANGED_ERROR =
    "The machine or its host-key trust changed during the test. Review the machine and try again.";

/**
 * Clean and validate a single folder entry returned by a remote daemon (rule 23).
 *
 * Drops any entry whose resolved path leaves `normalizedParent`, whose raw or cleaned name
 * contains `/`, `\`, or NUL, or whose raw or cleaned name is `.` or `..` (or includes `:` on
 * Windows). Escapes, control characters, and hidden values are stripped/redacted via `clean`.
 */
function cleanFolderEntryName(
    rawName: string,
    entryPath: string,
    normalizedParent: string,
    isWindows: boolean,
    clean: (text: string) => string,
): string | undefined {
    const paths = isWindows ? win32 : posix;
    const resolvedEntry = paths.resolve(entryPath);

    if (resolvedEntry === normalizedParent || paths.dirname(resolvedEntry) !== normalizedParent) {
        return undefined;
    }

    if (
        rawName === "" ||
        rawName === "." ||
        rawName === ".." ||
        UNSAFE_FOLDER_NAME_CHARS.test(rawName)
    ) {
        return undefined;
    }

    const cleaned = clean(rawName);

    if (
        cleaned === "" ||
        cleaned === "." ||
        cleaned === ".." ||
        UNSAFE_FOLDER_NAME_CHARS.test(cleaned) ||
        (isWindows && cleaned.includes(":"))
    ) {
        return undefined;
    }

    const rejoined = paths.resolve(normalizedParent, cleaned);

    if (rejoined === normalizedParent || paths.dirname(rejoined) !== normalizedParent) {
        return undefined;
    }

    return cleaned;
}

type TestFailureKind =
    "host-key-unknown" | "host-key-changed" | "tailscale-check" | "auth" | "network" | "other";

interface PendingScan {
    readonly machineId: string;
    readonly userId: string;
    readonly lines: readonly string[];
    readonly source: "scan" | "known-hosts";
    readonly stamp: string;
    readonly expiresAt: number;
}

interface PendingCa {
    readonly machineId: string;
    readonly userId: string;
    readonly type: string;
    readonly key: string;
    readonly fingerprint: string;
    readonly stamp: string;
    readonly expiresAt: number;
}

const AUTH_ERROR_PATTERN =
    /permission denied|publickey|authentication failed|too many authentication|no such identity|sign_and_send_pubkey|load key|passphrase/i;
const NETWORK_ERROR_PATTERN =
    /timed out|connection refused|could not resolve|no route to host|network is unreachable|connection closed|connection reset|broken pipe|kex_exchange_identification|name or service not known/i;

function classifyTestFailure(error: unknown): TestFailureKind {
    if (error instanceof HostKeyChangedError) {
        return "host-key-changed";
    }

    if (error instanceof HostKeyUnknownError) {
        return "host-key-unknown";
    }

    if (error instanceof TailscaleCheckRequiredError) {
        return "tailscale-check";
    }

    const message = error instanceof Error ? error.message : String(error);

    if (AUTH_ERROR_PATTERN.test(message)) {
        return "auth";
    }

    if (NETWORK_ERROR_PATTERN.test(message)) {
        return "network";
    }

    return "other";
}

/**
 * Read `<identityFile>.pub` (public key only) if it is a regular file under 16 KB.
 * Never stats, opens, or reads `<identityFile>` itself (security rule 19).
 */
function readAuthorizedPublicKey(identityFile: string | undefined): string | null {
    if (identityFile === undefined || identityFile === "") {
        return null;
    }

    const pubPath = `${identityFile}.pub`;

    try {
        const stat = lstatSync(pubPath);

        if (!stat.isFile() || stat.size === 0 || stat.size > MAX_AUTHORIZED_KEY_BYTES) {
            return null;
        }

        const text = readFileSync(pubPath, "utf8").trim();

        return text === "" ? null : text;
    } catch {
        return null;
    }
}

function assertSupportedSsh(web: ExtensionWeb, ssh: SshVersionInfo): void {
    if (ssh.state === "unsupported" || ssh.state === "missing") {
        throw web.error(
            400,
            ssh.advice ??
                "OpenSSH 8.7 or newer is required because Pi Pocket's generated ssh_config uses KnownHostsCommand and ForkAfterAuthentication.",
        );
    }
}

function parentFolderOf(remotePath: string, isWindows: boolean): string | null {
    if (isWindows) {
        const parent = win32.dirname(remotePath);

        return parent === remotePath ? null : parent;
    }

    const parent = posix.dirname(remotePath);

    return parent === remotePath ? null : parent;
}

/** Register the P0 Pi Pockets bookmark routes (`GET/POST/DELETE pockets`). */
export function registerPocketRoutes(web: ExtensionWeb, pockets: PocketList): void {
    web.route(
        "GET",
        "pockets",
        async () => ({
            pockets: await pockets.list(),
        }),
        { access: "owner" },
    );

    web.route(
        "POST",
        "pockets",
        async (request) => {
            try {
                const created = await pockets.add({
                    name: request.body.name,
                    url: request.body.url,
                });

                web.send("changed");

                return created;
            } catch (error) {
                if (error instanceof PocketListError) {
                    throw web.error(error.status, error.message);
                }

                throw error;
            }
        },
        { access: "owner" },
    );

    web.route(
        "DELETE",
        "pockets/:id",
        async (request) => {
            const id = request.params.id ?? "";

            if (!POCKET_ID.test(id)) {
                throw web.error(400, "Invalid Pi Pocket id.");
            }

            try {
                await pockets.remove(id);
            } catch (error) {
                if (error instanceof PocketListError) {
                    throw web.error(error.status, error.message);
                }

                throw error;
            }

            web.send("changed");

            return { ok: true };
        },
        { access: "owner" },
    );
}

const EDITABLE_MACHINE_FIELDS = [
    "name",
    "mode",
    "host",
    "user",
    "port",
    "identityFile",
    "proxyJump",
    "enabled",
] as const;

function changedMachineFieldsDetail(before: StoredMachine, after: StoredMachine): string {
    const changed: string[] = [];

    for (const field of EDITABLE_MACHINE_FIELDS) {
        if (before[field] !== after[field]) {
            if (field === "identityFile") {
                changed.push(`identityFile (${after.identityFile ?? "cleared"})`);
            } else {
                changed.push(field);
            }
        }
    }

    return changed.length === 0 ? "fields: none" : `fields: ${changed.join(", ")}`;
}

function actorOf(request: { readonly user: { readonly id: string; readonly name: string } }) {
    return { id: request.user.id, name: request.user.name };
}

/** Register all owner-only SSH remote-machine routes under `/api/x/remote-machines/`. */
export function registerMachineRoutes(
    web: ExtensionWeb,
    runtime: RemoteMachinesRuntime,
    options?: {
        readonly now?: () => number;
        readonly previewManager?: LoopbackPreviewRunner;
        readonly terminalManager?: RemoteTerminalRunner;
        readonly jobsManager?: DetachedJobsRunner;
    },
): () => void {
    const now = options?.now ?? (() => Date.now());
    const pendingScans = new Map<string, PendingScan>();
    const pendingCas = new Map<string, PendingCa>();
    const mutationRev = new Map<string, number>();

    const bumpMachineRev = (id: string): void => {
        mutationRev.set(id, (mutationRev.get(id) ?? 0) + 1);
    };

    const routeForSnapshot = (
        snapshot: ReadonlyMap<string, StoredMachine>,
        id: string,
    ): string[] => {
        const machine = snapshot.get(id);

        if (machine === undefined) {
            return [];
        }

        if (machine.mode === "user-config") {
            return [machine.id];
        }

        const managed = [...snapshot.values()].filter((entry) => entry.mode === "managed");

        try {
            return computeRouteOf(managed, machine.id);
        } catch {
            return [machine.id];
        }
    };

    /**
     * Settings stamp for `id` and every hop on its route (R4 / rule 3), including the `user-config`
     * alias. Capturing this before a scan, known_hosts lookup, or CA review and re-checking it
     * inside `runtime.withTrustLock` ensures `accept` refuses tokens minted before an edit,
     * forget, or remove — even under concurrent requests.
     */
    const machineStamp = (
        id: string,
        snapshot: ReadonlyMap<string, StoredMachine> = runtime.machinesSnapshot(),
    ): string | undefined => {
        if (!snapshot.has(id)) {
            return undefined;
        }

        const routeIds = routeForSnapshot(snapshot, id);
        const hops = (routeIds.length > 0 ? routeIds : [id]).map((hopId) => {
            const hop = snapshot.get(hopId);

            return {
                id: hopId,
                rev: mutationRev.get(hopId) ?? 0,
                mode: hop?.mode ?? null,
                alias: hop?.mode === "user-config" ? hop.host : null,
                host: hop?.host ?? null,
                port: hop?.port ?? null,
                user: hop?.user ?? null,
                identityFile: hop?.identityFile ?? null,
                proxyJump: hop?.proxyJump ?? null,
            };
        });

        return JSON.stringify(hops);
    };

    const prunePending = (): void => {
        const current = now();

        for (const [token, entry] of pendingScans) {
            if (current > entry.expiresAt) {
                pendingScans.delete(token);
            }
        }

        for (const [token, entry] of pendingCas) {
            if (current > entry.expiresAt) {
                pendingCas.delete(token);
            }
        }
    };

    const clearPendingForMachine = (
        id: string,
        snapshot?: ReadonlyMap<string, StoredMachine>,
    ): void => {
        const affected = new Set<string>([id]);

        if (snapshot !== undefined) {
            for (const machineId of snapshot.keys()) {
                if (routeForSnapshot(snapshot, machineId).includes(id)) {
                    affected.add(machineId);
                }
            }
        }

        for (const [token, entry] of pendingScans) {
            if (affected.has(entry.machineId)) {
                pendingScans.delete(token);
            }
        }

        for (const [token, entry] of pendingCas) {
            if (affected.has(entry.machineId)) {
                pendingCas.delete(token);
            }
        }
    };

    const requireMachineId = (raw: string | undefined): string => {
        const id = raw ?? "";

        if (!MACHINE_ID.test(id)) {
            throw web.error(400, "Invalid machine id.");
        }

        return id;
    };

    const requireMachine = async (id: string): Promise<StoredMachine> => {
        const machine = await runtime.registry.get(id);

        if (machine === undefined) {
            throw web.error(404, `Machine "${id}" not found.`);
        }

        return machine;
    };

    const mapError = (error: unknown): never => {
        if (error instanceof MachineRegistryError || error instanceof RemoteAddressError) {
            throw web.error(error.status, runtime.cleanText(error.message));
        }

        if (error instanceof HttpError) {
            throw web.error(error.status, runtime.cleanText(error.message));
        }

        throw error;
    };

    // 1. GET machines
    web.route(
        "GET",
        "machines",
        async (request) => {
            runtime.rememberUser(actorOf(request));
            const [stored, ssh] = await Promise.all([
                runtime.registry.list(),
                runtime.sshVersion(),
            ]);
            const problems = runtime.registry.problems();
            const allowed =
                jumpAllowed(runtime.configFile) && jumpAllowed(runtime.userModeConfigFile);
            const jump = allowed
                ? { allowed: true }
                : { allowed: false, reason: jumpPathRefusalReason("proxyJump") };

            const sessionCounts = new Map<string, number>();
            const sessions = request.sessions();

            runtime.syncSessions(sessions);

            for (const session of sessions) {
                try {
                    const parsed = parseAddress(session.cwd);

                    sessionCounts.set(parsed.id, (sessionCounts.get(parsed.id) ?? 0) + 1);
                } catch {
                    // Local folder or another workspace scheme.
                }
            }

            const connections = runtime.connections();
            const machines = await Promise.all(
                stored.map(async (machine) => {
                    const hostKeyError = connections?.lastHostKeyError(machine.id);
                    const accepted = runtime.hasAcceptedKey(machine.id);
                    const key: "none" | "accepted" | "changed" =
                        hostKeyError instanceof HostKeyChangedError
                            ? "changed"
                            : accepted
                              ? "accepted"
                              : "none";
                    const fingerprints =
                        key === "none"
                            ? []
                            : await fingerprintsForKnownHosts(
                                  runtime.knownHostsFile,
                                  hostKeyAlias(machine.id),
                              );
                    const route = runtime.routeOf(machine.id);
                    const unavailable =
                        runtime.provider.unavailable?.(formatAddress(machine.id, "/")) ?? null;

                    const ca = key === "accepted" && runtime.hasCertAuthority(machine.id);

                    return {
                        ...machine,
                        key,
                        ca,
                        fingerprints,
                        route,
                        unavailable,
                        sessions: sessionCounts.get(machine.id) ?? 0,
                        log: runtime.machineLog(machine.id),
                    };
                }),
            );

            return {
                machines,
                ssh,
                jump,
                problems,
                mcpWarning: REMOTE_MCP_OWNER_WARNING,
            };
        },
        { access: "owner" },
    );

    // 2a. POST machines
    web.route(
        "POST",
        "machines",
        async (request) => {
            assertSupportedSsh(web, await runtime.sshVersion());

            const by = actorOf(request);

            runtime.rememberUser(by);

            try {
                const created = await runtime.withTrustLock(async () => {
                    const added = await runtime.registry.add(
                        request.body as unknown as AddMachineInput,
                    );

                    bumpMachineRev(added.id);

                    return added;
                });

                await runtime.audit.record({
                    kind: "add",
                    machine: created.id,
                    by,
                    detail:
                        created.mode === "user-config"
                            ? `user-config (${created.host})`
                            : `${created.host}:${created.port ?? 22}`,
                });

                web.send("changed");

                return created;
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    // 2b. PUT machines/:id
    web.route(
        "PUT",
        "machines/:id",
        async (request) => {
            assertSupportedSsh(web, await runtime.sshVersion());

            const id = requireMachineId(request.params.id);
            const by = actorOf(request);

            runtime.rememberUser(by);

            try {
                const { before, updated } = await runtime.withTrustLock(async () => {
                    const snapshotBefore = runtime.machinesSnapshot();
                    const existing = snapshotBefore.get(id);

                    if (existing === undefined) {
                        throw web.error(404, `Machine "${id}" not found.`);
                    }

                    let next = await runtime.registry.update(
                        id,
                        request.body as unknown as UpdateMachinePatch,
                    );

                    const targetChanged =
                        existing.host !== next.host ||
                        existing.port !== next.port ||
                        existing.proxyJump !== next.proxyJump ||
                        existing.mode !== next.mode;
                    const routeFieldsChanged =
                        targetChanged ||
                        existing.user !== next.user ||
                        existing.identityFile !== next.identityFile;

                    if (targetChanged) {
                        const connections = runtime.connections();

                        connections?.close(id, "closed by the app");

                        if (connections !== undefined) {
                            await connections.forgetHostKey(id);
                        }

                        runtime.invalidateKnownHosts();
                    }

                    if (targetChanged || existing.user !== next.user) {
                        next = await runtime.registry.clearPlatform(id);
                    }

                    if (routeFieldsChanged) {
                        clearPendingForMachine(id, snapshotBefore);
                        clearPendingForMachine(id, runtime.machinesSnapshot());
                    }

                    bumpMachineRev(id);

                    return { before: existing, updated: next };
                });

                await runtime.audit.record({
                    kind: "edit",
                    machine: id,
                    by,
                    detail: changedMachineFieldsDetail(before, updated),
                });

                if (
                    before.enabled !== updated.enabled ||
                    before.host !== updated.host ||
                    before.port !== updated.port ||
                    before.proxyJump !== updated.proxyJump ||
                    before.mode !== updated.mode
                ) {
                    await runtime.notifyPolicyChanged(id);
                }

                web.send("changed");

                return updated;
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    // 3. POST machines/:id/enabled
    web.route(
        "POST",
        "machines/:id/enabled",
        async (request) => {
            const id = requireMachineId(request.params.id);
            const by = actorOf(request);

            runtime.rememberUser(by);

            if (typeof request.body.on !== "boolean") {
                throw web.error(400, '"on" must be true or false.');
            }

            try {
                const updated = await runtime.registry.setEnabled(id, request.body.on);

                await runtime.audit.record({
                    kind: updated.enabled ? "enable" : "disable",
                    machine: id,
                    by,
                });

                await runtime.postMachineActivity(
                    id,
                    updated.enabled ? `turned ${updated.name} on` : `turned ${updated.name} off`,
                    { by: by.id, sessions: request.sessions() },
                );

                await runtime.notifyPolicyChanged(id);
                web.send("changed");

                return updated;
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    // 4. POST machines/:id/scan
    web.route(
        "POST",
        "machines/:id/scan",
        async (request) => {
            assertSupportedSsh(web, await runtime.sshVersion());

            const id = requireMachineId(request.params.id);
            const snapshot = runtime.machinesSnapshot();

            if (!snapshot.has(id)) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            const routeIds = routeForSnapshot(snapshot, id);

            for (const hopId of routeIds.slice(0, -1)) {
                if (!runtime.hasAcceptedKey(hopId)) {
                    const hop = snapshot.get(hopId);
                    const hopName = hop?.name ?? hopId;

                    throw web.error(
                        409,
                        `The host key of jump host "${hopName}" (${hopId}) is not accepted yet; accept the jump machine first.`,
                    );
                }
            }

            const connections = runtime.connections();

            if (connections === undefined) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            const stamp = machineStamp(id, snapshot);

            if (stamp === undefined) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            let scanned: { lines: string[]; fingerprints: string[] };

            try {
                scanned = await connections.scanHostKey(id, request.signal);
            } catch (error) {
                if (request.signal.aborted) {
                    throw error;
                }

                if (error instanceof HostKeyUnknownError || error instanceof HostKeyChangedError) {
                    throw web.error(409, runtime.cleanText(error.message));
                }

                throw web.error(
                    400,
                    runtime.cleanText(error instanceof Error ? error.message : String(error)),
                );
            }

            const fingerprints = parseFingerprints(scanned.fingerprints, scanned.lines);

            if (fingerprints.length === 0 || fingerprints.length !== scanned.lines.length) {
                throw web.error(400, "Could not verify the fingerprint of each scanned host key.");
            }

            const differs =
                connections.hasMachine(id) && runtime.hasAcceptedKey(id)
                    ? !connections.keyLinesMatchTrusted(id, scanned.lines)
                    : false;
            const route = routeIds.map((hopId) => {
                const hop = snapshot.get(hopId);

                return {
                    id: hopId,
                    name: hop?.name ?? hopId,
                    host: hop?.host ?? hopId,
                };
            });
            const command = fingerprintCheckCommand(fingerprints);

            prunePending();

            if (pendingScans.size >= MAX_PENDING_SCANS) {
                const oldestKey = pendingScans.keys().next().value;

                if (oldestKey !== undefined) {
                    pendingScans.delete(oldestKey);
                }
            }

            const token = randomBytes(24).toString("base64url");

            pendingScans.set(token, {
                machineId: id,
                userId: request.user.id,
                lines: [...scanned.lines],
                source: "scan",
                stamp,
                expiresAt: now() + SCAN_TOKEN_TTL_MS,
            });

            return {
                token,
                fingerprints,
                route,
                command,
                differs,
            };
        },
        { access: "owner" },
    );

    // 5. POST machines/:id/accept
    web.route(
        "POST",
        "machines/:id/accept",
        async (request) => {
            const id = requireMachineId(request.params.id);

            if (!runtime.machinesSnapshot().has(id)) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            const token = request.body.token;

            if (typeof token !== "string" || token === "") {
                throw web.error(400, "Missing scan token.");
            }

            const pending = pendingScans.get(token);

            if (pending === undefined) {
                throw web.error(400, "Invalid or already used scan token.");
            }

            if (now() > pending.expiresAt) {
                pendingScans.delete(token);

                throw web.error(400, "Scan token has expired; scan the host key again.");
            }

            if (pending.machineId !== id) {
                throw web.error(400, "Scan token does not belong to this machine.");
            }

            if (pending.userId !== request.user.id) {
                throw web.error(400, "Scan token does not belong to this user.");
            }

            // One-use: consume before acquiring the trust-commit lock.
            pendingScans.delete(token);

            const machine = await runtime.withTrustLock(async () => {
                const snapshot = runtime.machinesSnapshot();
                const current = snapshot.get(id);

                if (current === undefined) {
                    throw web.error(404, `Machine "${id}" not found.`);
                }

                if (machineStamp(id, snapshot) !== pending.stamp) {
                    throw web.error(409, "The machine changed since the scan; scan again.");
                }

                const connections = runtime.connections();

                if (connections === undefined || !connections.hasMachine(id)) {
                    throw web.error(404, `Machine "${id}" not found.`);
                }

                try {
                    await connections.acceptHostKey(id, pending.lines);
                } catch (error) {
                    if (error instanceof HttpError) {
                        throw web.error(error.status, runtime.cleanText(error.message));
                    }

                    if (error instanceof HostKeyChangedError) {
                        throw web.error(409, runtime.cleanText(error.message));
                    }

                    throw web.error(
                        400,
                        runtime.cleanText(error instanceof Error ? error.message : String(error)),
                    );
                }

                runtime.invalidateKnownHosts();

                return current;
            });

            const fingerprints = await fingerprintsForKnownHosts(
                runtime.knownHostsFile,
                hostKeyAlias(id),
            );
            const by = actorOf(request);

            const fpSummary = fingerprints.map((fp) => `${fp.type} ${fp.sha256}`).join(", ");
            const detail =
                pending.source === "known-hosts"
                    ? `copied from known_hosts (${fpSummary})`
                    : fpSummary;

            runtime.rememberUser(by);
            await runtime.audit.record({
                kind: "key-accept",
                machine: id,
                by,
                detail,
            });

            await runtime.postMachineActivity(id, `accepted the host key for ${machine.name}`, {
                by: by.id,
                sessions: request.sessions(),
            });

            await runtime.notifyPolicyChanged(id);
            web.send("changed");

            return { ok: true, fingerprints };
        },
        { access: "owner" },
    );

    // 6. POST machines/:id/forget
    web.route(
        "POST",
        "machines/:id/forget",
        async (request) => {
            const id = requireMachineId(request.params.id);
            const by = actorOf(request);

            runtime.rememberUser(by);

            const machine = await runtime.withTrustLock(async () => {
                const snapshot = runtime.machinesSnapshot();
                const current = snapshot.get(id);

                if (current === undefined) {
                    throw web.error(404, `Machine "${id}" not found.`);
                }

                const connections = runtime.connections();

                connections?.close(id, "closed by the app");

                if (connections !== undefined) {
                    await connections.forgetHostKey(id);
                }

                runtime.invalidateKnownHosts();
                clearPendingForMachine(id, snapshot);
                bumpMachineRev(id);

                return current;
            });

            await runtime.audit.record({
                kind: "key-forget",
                machine: id,
                by,
            });

            await runtime.postMachineActivity(id, `forgot the host key for ${machine.name}`, {
                by: by.id,
                sessions: request.sessions(),
            });

            await runtime.notifyPolicyChanged(id);
            web.send("changed");

            return { ok: true };
        },
        { access: "owner" },
    );

    // 7. POST machines/:id/test
    web.route(
        "POST",
        "machines/:id/test",
        async (request) => {
            const startedOwnerAuthGen = runtime.ownerAuthGeneration();

            const assertRequestAuthority = (): void => {
                request.signal.throwIfAborted();

                if (runtime.ownerAuthGeneration() !== startedOwnerAuthGen) {
                    throw web.error(401, TEST_AUTH_CHANGED_ERROR);
                }
            };

            assertSupportedSsh(web, await runtime.sshVersion());

            const id = requireMachineId(request.params.id);
            const by = actorOf(request);

            runtime.rememberUser(by);
            runtime.syncSessions(request.sessions());
            await requireMachine(id);
            assertRequestAuthority();

            const connections = runtime.connections();

            if (connections === undefined) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            const existingKeyError = connections.lastHostKeyError(id);

            if (existingKeyError instanceof HostKeyChangedError) {
                const reason = runtime.cleanText(existingKeyError.message);

                await runtime.audit.record({
                    kind: "test",
                    machine: id,
                    by,
                    detail: "host-key-changed",
                    error: reason,
                });

                assertRequestAuthority();

                return {
                    ok: false,
                    kind: "host-key-changed" as const,
                    reason,
                };
            }

            const missingHop = connections.missingAcceptedKeyHop(id);

            if (missingHop !== undefined) {
                const reason =
                    missingHop !== id
                        ? `The host key of jump host "${missingHop}" is not trusted yet; accept "${missingHop}" first.`
                        : `The host key of "${id}" is not trusted yet; scan and accept its fingerprint first.`;

                await runtime.audit.record({
                    kind: "test",
                    machine: id,
                    by,
                    detail: "host-key-unknown",
                    error: reason,
                });

                assertRequestAuthority();

                return {
                    ok: false,
                    kind: "host-key-unknown" as const,
                    reason,
                };
            }

            const pinnedStamp = machineStamp(id);
            const pinnedTrustToken = runtime.testTrustToken(id);

            if (pinnedStamp === undefined || pinnedTrustToken === undefined) {
                throw web.error(409, TEST_STATE_CHANGED_ERROR);
            }

            const isPinnedStateCurrent = (): boolean => {
                if (
                    machineStamp(id) !== pinnedStamp ||
                    runtime.testTrustToken(id) !== pinnedTrustToken
                ) {
                    return false;
                }

                const liveConnections = runtime.connections();

                if (
                    liveConnections === undefined ||
                    liveConnections !== connections ||
                    !liveConnections.hasMachine(id) ||
                    liveConnections.lastHostKeyError(id) instanceof HostKeyChangedError
                ) {
                    return false;
                }

                try {
                    return liveConnections.missingAcceptedKeyHop(id) === undefined;
                } catch {
                    return false;
                }
            };

            const assertDeliveryAuthorityAndPin = (): void => {
                assertRequestAuthority();

                if (!isPinnedStateCurrent()) {
                    throw web.error(409, TEST_STATE_CHANGED_ERROR);
                }
            };

            const testAbort = new AbortController();

            const onRequestAbort = (): void => {
                testAbort.abort(request.signal.reason);
            };

            if (request.signal.aborted) {
                testAbort.abort(request.signal.reason);
            } else {
                request.signal.addEventListener("abort", onRequestAbort, { once: true });
            }

            const unsubscribeOwnerAuth = runtime.onOwnerAuthChanged(() => {
                testAbort.abort(web.error(401, TEST_AUTH_CHANGED_ERROR));
            });

            let detected;

            try {
                detected = await connections.testConnection(id, testAbort.signal);
            } catch (error) {
                if (request.signal.aborted) {
                    throw error;
                }

                assertRequestAuthority();

                const kind = classifyTestFailure(error);

                if (error instanceof TailscaleCheckRequiredError) {
                    assertDeliveryAuthorityAndPin();

                    const validatedUrl = validateTailscaleCheckUrl(error.authUrl);

                    await runtime.audit.record({
                        kind: "test",
                        machine: id,
                        by,
                        detail: "tailscale-check",
                        error: "Tailscale SSH check required.",
                    });

                    assertDeliveryAuthorityAndPin();

                    if (validatedUrl !== null) {
                        return {
                            ok: false,
                            kind: "tailscale-check" as const,
                            reason: TAILSCALE_CHECK_TEST_REASON,
                            tailscaleCheck: {
                                authUrl: validatedUrl,
                                context: error.context,
                            },
                        };
                    }

                    return {
                        ok: false,
                        kind: "tailscale-check" as const,
                        reason: TAILSCALE_CHECK_UNAVAILABLE_REASON,
                    };
                }

                if (error instanceof HostKeyChangedError) {
                    if (machineStamp(id) !== pinnedStamp) {
                        throw web.error(409, TEST_STATE_CHANGED_ERROR);
                    }

                    web.send("changed");

                    const reason = runtime.cleanText(error.message);

                    await runtime.audit.record({
                        kind: "test",
                        machine: id,
                        by,
                        detail: kind,
                        error: reason,
                    });

                    assertRequestAuthority();

                    if (machineStamp(id) !== pinnedStamp) {
                        throw web.error(409, TEST_STATE_CHANGED_ERROR);
                    }

                    return {
                        ok: false,
                        kind,
                        reason,
                    };
                }

                assertDeliveryAuthorityAndPin();

                const message = error instanceof Error ? error.message : String(error);
                const reason = runtime.cleanText(message);

                await runtime.audit.record({
                    kind: "test",
                    machine: id,
                    by,
                    detail: kind,
                    error: reason,
                });

                assertDeliveryAuthorityAndPin();

                return {
                    ok: false,
                    kind,
                    reason,
                };
            } finally {
                request.signal.removeEventListener("abort", onRequestAbort);
                unsubscribeOwnerAuth();
            }

            assertDeliveryAuthorityAndPin();

            const updated = await runtime.registry.setPlatform(id, {
                platform: detected.platform,
                arch: detected.arch,
                home: detected.home,
                ...(detected.shell === undefined ? {} : { shell: detected.shell }),
            });

            await runtime.audit.record({
                kind: "test",
                machine: id,
                by,
                detail: "ok",
            });

            assertDeliveryAuthorityAndPin();

            web.send("changed");

            return {
                ok: true,
                platform: updated.platform!.platform,
                arch: updated.platform!.arch,
                home: updated.platform!.home,
                warnings: detected.warnings.map((warning) => runtime.cleanText(warning)),
            };
        },
        { access: "owner" },
    );

    // 8. GET machines/:id/folders?path=
    web.route(
        "GET",
        "machines/:id/folders",
        async (request) => {
            assertSupportedSsh(web, await runtime.sshVersion());

            const id = requireMachineId(request.params.id);
            const machine = await requireMachine(id);
            const unavailable = runtime.provider.unavailable?.(formatAddress(id, "/"));

            if (unavailable !== undefined) {
                throw web.error(409, unavailable);
            }

            const queryPath = request.query.get("path");
            const targetPath =
                queryPath !== null && queryPath !== "" ? queryPath : machine.platform?.home;

            if (targetPath === undefined || targetPath === "") {
                throw web.error(400, "Test the connection first or provide a folder path.");
            }

            try {
                validateAndFormatRemotePath(id, targetPath, machine.platform?.platform);
            } catch (error) {
                return mapError(error);
            }

            const env = runtime.provider.env(formatAddress(id, targetPath));
            const ctx = withAbortSignal(request.signal, BACKGROUND_CONTEXT);
            const canonical = await awaitWithContext(env.canonicalPath(targetPath, ctx), ctx);

            request.signal.throwIfAborted();

            if (!canonical.ok) {
                throw web.error(400, runtime.cleanText(canonical.error.message));
            }

            const realPath = canonical.value;

            try {
                validateAndFormatRemotePath(id, realPath, machine.platform?.platform);
            } catch (error) {
                return mapError(error);
            }

            const info = await awaitWithContext(env.fileInfo(realPath, ctx), ctx);

            request.signal.throwIfAborted();

            if (!info.ok) {
                throw web.error(400, runtime.cleanText(info.error.message));
            }

            if (info.value.kind !== "directory") {
                throw web.error(400, "Path is not a folder.");
            }

            const isWindows =
                machine.platform?.platform === "win32" || /^[A-Za-z]:[\\/]/.test(realPath);
            const normalizedParent = (isWindows ? win32 : posix).resolve(realPath);
            const readerResult = await awaitWithContext(env.openDirReader(realPath, ctx), ctx);

            request.signal.throwIfAborted();

            if (!readerResult.ok) {
                throw web.error(400, runtime.cleanText(readerResult.error.message));
            }

            const reader = readerResult.value;
            const seen = new Set<string>();
            let scanned = 0;
            let hitScanCap = false;

            try {
                while (scanned < MAX_FOLDER_SCAN_ENTRIES) {
                    const remaining = MAX_FOLDER_SCAN_ENTRIES - scanned;
                    const page = await awaitWithContext(
                        reader.next(Math.min(FOLDER_READ_PAGE_SIZE, remaining), ctx),
                        ctx,
                    );

                    request.signal.throwIfAborted();

                    if (!page.ok) {
                        throw web.error(400, runtime.cleanText(page.error.message));
                    }

                    for (let i = 0; i < page.value.entries.length; i += 1) {
                        const entry = page.value.entries[i]!;

                        scanned += 1;

                        if (entry.kind === "directory") {
                            const safeName = cleanFolderEntryName(
                                entry.name,
                                entry.path,
                                normalizedParent,
                                isWindows,
                                runtime.cleanText,
                            );

                            if (safeName !== undefined) {
                                seen.add(safeName);
                            }
                        }

                        if (scanned >= MAX_FOLDER_SCAN_ENTRIES) {
                            if (i + 1 < page.value.entries.length || !page.value.done) {
                                hitScanCap = true;
                            }

                            break;
                        }
                    }

                    if (page.value.done || page.value.entries.length === 0) {
                        break;
                    }
                }
            } finally {
                await reader.close(BACKGROUND_CONTEXT).catch(() => {});
            }

            const truncated = hitScanCap || seen.size > MAX_FOLDER_ENTRIES;
            const folders = [...seen]
                .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
                .slice(0, MAX_FOLDER_ENTRIES)
                .map((name) => ({ name }));

            return {
                path: realPath,
                parent: parentFolderOf(realPath, isWindows),
                folders,
                truncated,
            };
        },
        { access: "owner" },
    );

    // 9. POST machines/:id/sessions
    web.route(
        "POST",
        "machines/:id/sessions",
        async (request) => {
            assertSupportedSsh(web, await runtime.sshVersion());

            const id = requireMachineId(request.params.id);
            const by = actorOf(request);

            runtime.rememberUser(by);
            await requireMachine(id);

            const path = request.body.path;

            if (typeof path !== "string") {
                throw web.error(400, "Folder path must be text.");
            }

            const title = request.body.title;

            if (title !== undefined && typeof title !== "string") {
                throw web.error(400, "Session title must be text.");
            }

            let cwd: string;

            try {
                cwd = formatAddress(id, path);
            } catch (error) {
                return mapError(error);
            }

            try {
                const created = await request.createSession({
                    cwd,
                    ...(title === undefined ? {} : { title }),
                });
                const resolvedCwd = runtime.cwdOf(created.id) ?? cwd;
                let remoteFolder = parseAddress(cwd).path;

                try {
                    remoteFolder = parseAddress(resolvedCwd).path;
                } catch {
                    // Fall back to the requested normalized path.
                }

                await runtime.recordSessionStart(created.id, id, remoteFolder, by);
                runtime.trackSession(created.id, resolvedCwd, false, now());

                return { id: created.id };
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    // 10. DELETE machines/:id (rule 29)
    web.route(
        "DELETE",
        "machines/:id",
        async (request) => {
            const id = requireMachineId(request.params.id);
            const by = actorOf(request);

            runtime.rememberUser(by);

            let machine: StoredMachine;

            try {
                machine = await runtime.withTrustLock(async () => {
                    const snapshot = runtime.machinesSnapshot();
                    const current = snapshot.get(id);

                    if (current === undefined) {
                        throw web.error(404, `Machine "${id}" not found.`);
                    }

                    const dependent = [...snapshot.values()].find(
                        (other) => other.id !== id && other.proxyJump === id,
                    );

                    if (dependent !== undefined) {
                        throw web.error(
                            409,
                            `Cannot remove "${id}" because "${dependent.id}" jumps through it.`,
                        );
                    }

                    const connections = runtime.connections();

                    // Order per rule 29: close connections -> forget key -> remove from registry -> rebuild configs.
                    connections?.close(id, "removed");

                    if (connections !== undefined) {
                        await connections.forgetHostKey(id);
                    }

                    runtime.invalidateKnownHosts();
                    clearPendingForMachine(id, snapshot);
                    bumpMachineRev(id);
                    await runtime.registry.remove(id);

                    return current;
                });
            } catch (error) {
                return mapError(error);
            }

            await runtime.audit.record({
                kind: "remove",
                machine: id,
                by,
            });

            await runtime.postMachineActivity(id, `removed ${machine.name}`, {
                by: by.id,
                sessions: request.sessions(),
            });

            const authorizedKey = readAuthorizedPublicKey(machine.identityFile);

            await runtime.notifyPolicyChanged(id);
            web.send("changed");

            return { removed: true, authorizedKey };
        },
        { access: "owner" },
    );

    // 11. POST import
    web.route(
        "POST",
        "import",
        async (request) => {
            try {
                return await importSshConfig(request.body.alias, {
                    ...(runtime.sshProgram === undefined ? {} : { ssh: runtime.sshProgram }),
                    ...(runtime.userConfigFile === undefined
                        ? {}
                        : { configFile: runtime.userConfigFile }),
                    signal: request.signal,
                    redact: runtime.redact,
                });
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    // 12. GET audit?machine=&limit=
    web.route(
        "GET",
        "audit",
        async (request) => {
            runtime.rememberUser(actorOf(request));

            const rawMachine = request.query.get("machine");
            let machine: string | undefined;

            if (rawMachine !== null && rawMachine !== "") {
                if (!MACHINE_ID.test(rawMachine)) {
                    throw web.error(400, "Invalid machine id.");
                }

                machine = rawMachine;
            }

            const rawLimit = request.query.get("limit");
            const limit = rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : undefined;
            const records = await runtime.audit.read({
                ...(machine === undefined ? {} : { machine }),
                ...(limit === undefined ? {} : { limit }),
            });

            return { records };
        },
        { access: "owner" },
    );

    // 13. POST machines/:id/ca (review CA public key line -> one-use token)
    web.route(
        "POST",
        "machines/:id/ca",
        async (request) => {
            assertSupportedSsh(web, await runtime.sshVersion());

            const id = requireMachineId(request.params.id);

            runtime.rememberUser(actorOf(request));
            const snapshot = runtime.machinesSnapshot();
            const stamp = machineStamp(id, snapshot);

            if (stamp === undefined) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            let inspected;

            try {
                inspected = await inspectCertAuthorityLine(request.body.line, {
                    signal: request.signal,
                });
            } catch (error) {
                return mapError(error);
            }

            prunePending();

            if (pendingCas.size >= MAX_PENDING_SCANS) {
                const oldestKey = pendingCas.keys().next().value;

                if (oldestKey !== undefined) {
                    pendingCas.delete(oldestKey);
                }
            }

            const token = randomBytes(24).toString("base64url");

            pendingCas.set(token, {
                machineId: id,
                userId: request.user.id,
                type: inspected.type,
                key: inspected.key,
                fingerprint: inspected.fingerprint,
                stamp,
                expiresAt: now() + SCAN_TOKEN_TTL_MS,
            });

            return {
                token,
                fingerprint: inspected.fingerprint,
                type: inspected.type,
            };
        },
        { access: "owner" },
    );

    // 14. POST machines/:id/ca/accept (commit reviewed CA public key line)
    web.route(
        "POST",
        "machines/:id/ca/accept",
        async (request) => {
            const id = requireMachineId(request.params.id);
            const by = actorOf(request);

            runtime.rememberUser(by);

            if (!runtime.machinesSnapshot().has(id)) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            const token = request.body.token;

            if (typeof token !== "string" || token === "") {
                throw web.error(400, "Missing CA review token.");
            }

            const pending = pendingCas.get(token);

            if (pending === undefined) {
                throw web.error(400, "Invalid or already used CA token.");
            }

            if (now() > pending.expiresAt) {
                pendingCas.delete(token);

                throw web.error(400, "CA review token has expired; paste the CA key again.");
            }

            if (pending.machineId !== id) {
                throw web.error(400, "CA review token does not belong to this machine.");
            }

            if (pending.userId !== request.user.id) {
                throw web.error(400, "CA review token does not belong to this user.");
            }

            // One-use: consume before acquiring the trust-commit lock.
            pendingCas.delete(token);

            const machine = await runtime.withTrustLock(async () => {
                const snapshot = runtime.machinesSnapshot();
                const current = snapshot.get(id);

                if (current === undefined) {
                    throw web.error(404, `Machine "${id}" not found.`);
                }

                if (machineStamp(id, snapshot) !== pending.stamp) {
                    throw web.error(409, "The machine changed since the scan; scan again.");
                }

                const connections = runtime.connections();

                if (connections === undefined || !connections.hasMachine(id)) {
                    throw web.error(404, `Machine "${id}" not found.`);
                }

                try {
                    await connections.acceptCertAuthority(id, pending.type, pending.key);
                } catch (error) {
                    if (error instanceof HttpError) {
                        throw web.error(error.status, runtime.cleanText(error.message));
                    }

                    throw web.error(
                        400,
                        runtime.cleanText(error instanceof Error ? error.message : String(error)),
                    );
                }

                runtime.invalidateKnownHosts();

                return current;
            });

            const fingerprints = await fingerprintsForKnownHosts(
                runtime.knownHostsFile,
                hostKeyAlias(id),
            );

            await runtime.audit.record({
                kind: "key-accept",
                machine: id,
                by,
                detail: `certificate authority (${pending.type} ${pending.fingerprint})`,
            });

            await runtime.postMachineActivity(
                id,
                `trusted a certificate authority for ${machine.name}`,
                { by: by.id, sessions: request.sessions() },
            );

            await runtime.notifyPolicyChanged(id);
            web.send("changed");

            return {
                ok: true,
                fingerprint: pending.fingerprint,
                type: pending.type,
                fingerprints,
            };
        },
        { access: "owner" },
    );

    // 15. POST machines/:id/known-hosts (copy host keys from owner's known_hosts -> review token)
    web.route(
        "POST",
        "machines/:id/known-hosts",
        async (request) => {
            const id = requireMachineId(request.params.id);

            runtime.rememberUser(actorOf(request));
            const snapshot = runtime.machinesSnapshot();
            const machine = snapshot.get(id);

            if (machine === undefined) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            const stamp = machineStamp(id, snapshot);

            if (stamp === undefined) {
                throw web.error(404, `Machine "${id}" not found.`);
            }

            let found;

            try {
                found = await lookupUserKnownHosts(machine.host, machine.port, hostKeyAlias(id), {
                    ...(runtime.userKnownHostsFile === undefined
                        ? {}
                        : { knownHostsFile: runtime.userKnownHostsFile }),
                    signal: request.signal,
                });
            } catch (error) {
                return mapError(error);
            }

            prunePending();

            if (pendingScans.size >= MAX_PENDING_SCANS) {
                const oldestKey = pendingScans.keys().next().value;

                if (oldestKey !== undefined) {
                    pendingScans.delete(oldestKey);
                }
            }

            const token = randomBytes(24).toString("base64url");

            pendingScans.set(token, {
                machineId: id,
                userId: request.user.id,
                lines: [...found.lines],
                source: "known-hosts",
                stamp,
                expiresAt: now() + SCAN_TOKEN_TTL_MS,
            });

            return {
                token,
                fingerprints: found.fingerprints,
                lines: found.lines.length,
            };
        },
        { access: "owner" },
    );

    const requireMcpServerId = (raw: string | undefined): string => {
        const id = raw ?? "";

        if (!MCP_SERVER_ID.test(id)) {
            throw web.error(400, "Invalid MCP server id.");
        }

        return id;
    };

    // 13a. GET machines/:id/mcp — list owner-configured machine-local MCP stdio servers (no SSH I/O)
    web.route(
        "GET",
        "machines/:id/mcp",
        async (request) => {
            const id = requireMachineId(request.params.id);

            runtime.rememberUser(actorOf(request));

            try {
                const servers = await runtime.registry.listMcpServers(id);

                return {
                    machineId: id,
                    warning: REMOTE_MCP_OWNER_WARNING,
                    servers,
                };
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    // 13b. POST machines/:id/mcp — add one owner-curated machine-local MCP stdio server
    web.route(
        "POST",
        "machines/:id/mcp",
        async (request) => {
            const id = requireMachineId(request.params.id);
            const by = actorOf(request);

            runtime.rememberUser(by);

            try {
                const server = await runtime.withTrustLock(async () => {
                    const added = await runtime.registry.addMcpServer(
                        id,
                        request.body as unknown as AddMcpServerInput,
                    );

                    bumpMachineRev(id);

                    return added;
                });

                await runtime.audit.record({
                    kind: "edit",
                    machine: id,
                    by,
                    detail: `mcp add ${server.id}`,
                });

                web.send("changed");

                return {
                    server,
                    warning: REMOTE_MCP_OWNER_WARNING,
                };
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    // 13c. PUT machines/:id/mcp/:serverId — update or enable/disable one machine-local MCP server
    web.route(
        "PUT",
        "machines/:id/mcp/:serverId",
        async (request) => {
            const id = requireMachineId(request.params.id);
            const serverId = requireMcpServerId(request.params.serverId);
            const by = actorOf(request);

            runtime.rememberUser(by);

            try {
                const server = await runtime.withTrustLock(async () => {
                    const updated = await runtime.registry.updateMcpServer(
                        id,
                        serverId,
                        request.body as unknown as UpdateMcpServerPatch,
                    );

                    bumpMachineRev(id);

                    return updated;
                });

                runtime.terminateMcp(
                    id,
                    serverId,
                    `Remote MCP server "${serverId}" on "${id}" was updated.`,
                );
                await runtime.notifyPolicyChanged(id);

                await runtime.audit.record({
                    kind: "edit",
                    machine: id,
                    by,
                    detail: `mcp edit ${server.id} (${server.enabled ? "enabled" : "disabled"})`,
                });

                web.send("changed");

                return {
                    server,
                    warning: REMOTE_MCP_OWNER_WARNING,
                };
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    // 13d. DELETE machines/:id/mcp/:serverId — remove one machine-local MCP server
    web.route(
        "DELETE",
        "machines/:id/mcp/:serverId",
        async (request) => {
            const id = requireMachineId(request.params.id);
            const serverId = requireMcpServerId(request.params.serverId);
            const by = actorOf(request);

            runtime.rememberUser(by);

            try {
                await runtime.withTrustLock(async () => {
                    await runtime.registry.removeMcpServer(id, serverId);
                    bumpMachineRev(id);
                });

                runtime.terminateMcp(
                    id,
                    serverId,
                    `Remote MCP server "${serverId}" on "${id}" was removed.`,
                );
                await runtime.notifyPolicyChanged(id);

                await runtime.audit.record({
                    kind: "edit",
                    machine: id,
                    by,
                    detail: `mcp remove ${serverId}`,
                });

                web.send("changed");

                return { ok: true };
            } catch (error) {
                return mapError(error);
            }
        },
        { access: "owner" },
    );

    const disposeLoopbackPreview =
        options?.previewManager === undefined
            ? () => {}
            : registerLoopbackPreviewRoute(web, runtime, options.previewManager, {
                  machineStamp: (id) => machineStamp(id),
              });
    const disposeTerminal =
        options?.terminalManager === undefined
            ? () => {}
            : registerTerminalRoutes(web, runtime, options.terminalManager, {
                  machineStamp: (id) => machineStamp(id),
              });
    const disposeDetachedJobs =
        options?.jobsManager === undefined
            ? () => {}
            : registerDetachedJobsRoutes(web, runtime, options.jobsManager, {
                  machineStamp: (id) => machineStamp(id),
              });

    return () => {
        disposeDetachedJobs();
        disposeTerminal();
        disposeLoopbackPreview();
        pendingScans.clear();
        pendingCas.clear();
    };
}
