import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hashPeerMutationIntent } from "../src/server/peers/admission-codec.ts";
import { createPeerOrigin } from "../src/server/peers/fence.ts";
import { PeerProtocolError } from "../src/server/peers/limits.ts";
import {
    assertSandboxOnlyNarrowing,
    assertSandboxOnlyStartAllowed,
    buildPeerSandboxStartSummary,
    createPeerSandboxBinding,
    evaluateServerBSandboxReadiness,
    hashPeerStartIntent,
    hasPeerStartMaterials,
    isPeerOwnedSandboxCwd,
    isPeerSandboxStartPayload,
    isSandboxOnlyCeiling,
    isSandboxOnlyNarrowerOrEqual,
    matchesPeerSandboxBinding,
    negotiateSandboxOnlyMode,
    PEER_CAPABILITY_SANDBOX_ONLY_V1,
    PEER_SANDBOX_ID_PATTERN,
    PEER_SANDBOX_KIND,
    PEER_SANDBOX_NETWORK_MODE,
    peerSandboxWorkspaceCwd,
    validatePeerSandboxBinding,
    validatePeerStartSandboxedFlag,
    validatePeerStartSandboxRequest,
    validatePeerStartWireBody,
    validateSandboxOnlyCeilingFields,
    validateSandboxOnlyFlag,
    validateSandboxOnlyPreset,
} from "../src/server/peers/sandbox-policy.ts";

const LINK_A = "a".repeat(32);
const LINK_B = "b".repeat(32);
const OP_KEY = "1700000000000.startOpKey1234567890";
const SHA256_KEY = "0123456789abcdef".repeat(4);
const MODEL = "anthropic/claude-sonnet-4-5";
const SANDBOX_ID = "sb-alpha-01";

function assertPeerError(fn: () => unknown, code: string, status?: number): void {
    assert.throws(fn, (err: unknown) => {
        assert.ok(
            err instanceof PeerProtocolError,
            `expected PeerProtocolError, got ${String(err)}`,
        );
        assert.equal(err.code, code);

        if (status !== undefined) {
            assert.equal(err.status, status);
        }

        return true;
    });
}

describe("peer sandbox-only ceiling normalization and invariants", () => {
    it("exports versioned capability name and strict sandbox constants", () => {
        assert.equal(PEER_CAPABILITY_SANDBOX_ONLY_V1, "peer.sandbox.only.v1");
        assert.equal(PEER_SANDBOX_KIND, "gondolin");
        assert.equal(PEER_SANDBOX_NETWORK_MODE, "off");
        assert.equal(PEER_SANDBOX_ID_PATTERN.test(SANDBOX_ID), true);
        assert.equal(peerSandboxWorkspaceCwd(SANDBOX_ID), `gondolin://${SANDBOX_ID}/workspace`);
    });

    it("keeps legacy ceilings without sandboxOnly unchanged", () => {
        assert.equal(validateSandboxOnlyFlag(undefined), undefined);
        assert.equal(validateSandboxOnlyFlag(false), undefined);
        assert.equal(validateSandboxOnlyFlag(true), true);

        const legacyDrive = {
            reach: "all" as const,
            folders: ["repo"],
            allowWorktree: true,
        };

        assert.equal(isSandboxOnlyCeiling(legacyDrive), false);
        assert.equal(validateSandboxOnlyCeilingFields(legacyDrive), false);
        assert.equal(
            validateSandboxOnlyCeilingFields({ ...legacyDrive, sandboxOnly: false }),
            false,
        );
    });

    it("accepts valid sandboxOnly: true ceilings with reach 'own', empty folders, and no worktree", () => {
        const validOmittedWorktree = {
            reach: "own" as const,
            folders: [] as const,
            sandboxOnly: true,
        };
        const validFalseWorktree = {
            reach: "own" as const,
            folders: [] as const,
            allowWorktree: false,
            sandboxOnly: true,
            scopes: ["list", "read"] as const,
        };

        assert.equal(isSandboxOnlyCeiling(validOmittedWorktree), true);
        assert.equal(validateSandboxOnlyCeilingFields(validOmittedWorktree), true);
        assert.equal(validateSandboxOnlyCeilingFields(validFalseWorktree), true);
    });

    it("rejects sandboxOnly: true with reach 'all', host folders, worktree, or non-boolean flag", () => {
        assertPeerError(
            () =>
                validateSandboxOnlyCeilingFields({
                    reach: "all",
                    folders: [],
                    sandboxOnly: true,
                }),
            "INVALID_INPUT",
            400,
        );
        assertPeerError(
            () =>
                validateSandboxOnlyCeilingFields({
                    reach: "own",
                    folders: ["repo"],
                    sandboxOnly: true,
                }),
            "INVALID_INPUT",
            400,
        );
        assertPeerError(
            () =>
                validateSandboxOnlyCeilingFields({
                    reach: "own",
                    folders: [],
                    allowWorktree: true,
                    sandboxOnly: true,
                }),
            "INVALID_INPUT",
            400,
        );

        for (const bad of ["true", 1, 0, null, {}, []]) {
            assertPeerError(
                () =>
                    validateSandboxOnlyCeilingFields({
                        reach: "own",
                        folders: [],
                        sandboxOnly: bad,
                    }),
                "INVALID_INPUT",
                400,
            );
        }
    });

    it("allows sandboxOnly: true only on the orchestrate preset", () => {
        assert.equal(validateSandboxOnlyPreset("orchestrate", true), true);
        assert.equal(validateSandboxOnlyPreset("watch", undefined), false);
        assert.equal(validateSandboxOnlyPreset("watch", false), false);
        assert.equal(validateSandboxOnlyPreset("drive", false), false);

        assertPeerError(() => validateSandboxOnlyPreset("watch", true), "INVALID_INPUT", 400);
        assertPeerError(() => validateSandboxOnlyPreset("drive", true), "INVALID_INPUT", 400);
        assertPeerError(
            () => validateSandboxOnlyPreset("orchestrate", "yes"),
            "INVALID_INPUT",
            400,
        );
    });
});

describe("peer sandbox-only ceiling narrowing lattice", () => {
    it("refuses widening from sandboxOnly: true to false or undefined", () => {
        assert.equal(isSandboxOnlyNarrowerOrEqual(true, false), false);
        assert.equal(isSandboxOnlyNarrowerOrEqual(true, undefined), false);
        assert.equal(isSandboxOnlyNarrowerOrEqual(true, true), true);
        assert.equal(isSandboxOnlyNarrowerOrEqual(false, false), true);
        assert.equal(isSandboxOnlyNarrowerOrEqual(false, undefined), true);
        assert.equal(isSandboxOnlyNarrowerOrEqual(undefined, false), true);
        assert.equal(isSandboxOnlyNarrowerOrEqual(undefined, undefined), true);
        assert.equal(isSandboxOnlyNarrowerOrEqual(false, true), true);
        assert.equal(isSandboxOnlyNarrowerOrEqual(undefined, true), true);
    });

    it("throws CEILING_WIDENING when relaxing sandboxOnly: true and validates invariants when narrowing into sandboxOnly: true", () => {
        const sandboxCeiling = {
            reach: "own" as const,
            folders: [] as const,
            sandboxOnly: true,
        };

        assertPeerError(
            () =>
                assertSandboxOnlyNarrowing(sandboxCeiling, {
                    reach: "own",
                    folders: [],
                    sandboxOnly: false,
                }),
            "CEILING_WIDENING",
            400,
        );
        assertPeerError(
            () =>
                assertSandboxOnlyNarrowing(sandboxCeiling, {
                    reach: "own",
                    folders: [],
                }),
            "CEILING_WIDENING",
            400,
        );

        // Staying sandbox-only is valid.
        assert.doesNotThrow(() => assertSandboxOnlyNarrowing(sandboxCeiling, sandboxCeiling));

        // Narrowing a host ceiling into a valid sandbox-only ceiling is valid.
        assert.doesNotThrow(() =>
            assertSandboxOnlyNarrowing(
                {
                    reach: "all",
                    folders: ["repo"],
                    allowWorktree: true,
                },
                sandboxCeiling,
            ),
        );

        // Narrowing into sandboxOnly: true while keeping reach 'all', folders, or worktree is rejected.
        assertPeerError(
            () =>
                assertSandboxOnlyNarrowing(
                    { reach: "all", folders: ["repo"] },
                    { reach: "all", folders: [], sandboxOnly: true },
                ),
            "INVALID_INPUT",
            400,
        );
        assertPeerError(
            () =>
                assertSandboxOnlyNarrowing(
                    { reach: "own", folders: ["repo"] },
                    { reach: "own", folders: ["repo"], sandboxOnly: true },
                ),
            "INVALID_INPUT",
            400,
        );
        assertPeerError(
            () =>
                assertSandboxOnlyNarrowing(
                    { reach: "own", folders: [], allowWorktree: true },
                    { reach: "own", folders: [], allowWorktree: true, sandboxOnly: true },
                ),
            "INVALID_INPUT",
            400,
        );
    });
});

describe("peer sandbox-only capability negotiation and start materials", () => {
    const sandboxCeiling = {
        reach: "own" as const,
        folders: [] as const,
        models: [MODEL] as const,
        sandboxOnly: true,
    };

    it("allows sandbox-only start when both sides support peer.sandbox.only.v1 and B Gondolin is available", () => {
        const result = negotiateSandboxOnlyMode({
            ceiling: sandboxCeiling,
            commonCapabilities: ["peer.fence.v1", PEER_CAPABILITY_SANDBOX_ONLY_V1],
            remoteAdvertised: ["peer.fence.v1", PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSupported: ["peer.fence.v1", PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSandboxAvailable: true,
        });

        assert.deepEqual(result, {
            mode: "sandbox-only",
            sandboxOnlyRequired: true,
            sandboxOnlyReady: true,
            startAllowedBySandboxPolicy: true,
            denialCode: null,
            denialReason: null,
        });
        assert.equal(hasPeerStartMaterials(sandboxCeiling, result.sandboxOnlyReady), true);
        assert.doesNotThrow(() => assertSandboxOnlyStartAllowed(result));

        const serverBResult = evaluateServerBSandboxReadiness({
            ceiling: sandboxCeiling,
            remoteAdvertised: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSupported: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSandboxAvailable: true,
        });

        assert.equal(serverBResult.sandboxOnlyReady, true);
        assert.equal(serverBResult.startAllowedBySandboxPolicy, true);
    });

    it("allows A-side negotiation when localSandboxAvailable is omitted and capability is mutually supported", () => {
        const result = negotiateSandboxOnlyMode({
            ceiling: sandboxCeiling,
            commonCapabilities: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
        });

        assert.equal(result.mode, "sandbox-only");
        assert.equal(result.sandboxOnlyReady, true);
        assert.equal(result.startAllowedBySandboxPolicy, true);
        assert.equal(result.denialCode, null);
    });

    it("fails closed when old/unaware peer lacks peer.sandbox.only.v1 or remoteAdvertised is null", () => {
        const missingRemote = negotiateSandboxOnlyMode({
            ceiling: sandboxCeiling,
            commonCapabilities: ["peer.fence.v1", "peer.sessions.v1"],
            remoteAdvertised: ["peer.fence.v1", "peer.sessions.v1"],
            localSupported: ["peer.fence.v1", PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSandboxAvailable: true,
        });

        assert.equal(missingRemote.mode, "sandbox-only");
        assert.equal(missingRemote.sandboxOnlyRequired, true);
        assert.equal(missingRemote.sandboxOnlyReady, false);
        assert.equal(missingRemote.startAllowedBySandboxPolicy, false);
        assert.equal(missingRemote.denialCode, "CAPABILITY_REQUIRED");
        assert.equal(hasPeerStartMaterials(sandboxCeiling, missingRemote.sandboxOnlyReady), false);
        assertPeerError(
            () => assertSandboxOnlyStartAllowed(missingRemote),
            "CAPABILITY_REQUIRED",
            400,
        );

        const unknownRemote = negotiateSandboxOnlyMode({
            ceiling: sandboxCeiling,
            remoteAdvertised: null,
            localSupported: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSandboxAvailable: true,
        });

        assert.equal(unknownRemote.sandboxOnlyReady, false);
        assert.equal(unknownRemote.startAllowedBySandboxPolicy, false);
        assert.equal(unknownRemote.denialCode, "CAPABILITY_REQUIRED");

        // Fail closed when localSupported is missing and commonCapabilities is omitted.
        const missingLocal = negotiateSandboxOnlyMode({
            ceiling: sandboxCeiling,
            remoteAdvertised: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSandboxAvailable: true,
        });

        assert.equal(missingLocal.sandboxOnlyReady, false);
        assert.equal(missingLocal.denialCode, "CAPABILITY_REQUIRED");

        // Fail closed if commonCapabilities disagrees with remoteAdvertised or localSupported.
        const conflicting = negotiateSandboxOnlyMode({
            ceiling: sandboxCeiling,
            commonCapabilities: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            remoteAdvertised: ["peer.fence.v1"],
            localSupported: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSandboxAvailable: true,
        });

        assert.equal(conflicting.sandboxOnlyReady, false);
        assert.equal(conflicting.denialCode, "CAPABILITY_REQUIRED");
    });

    it("fails closed with SANDBOX_UNAVAILABLE when B Gondolin is unavailable", () => {
        const unavailable = evaluateServerBSandboxReadiness({
            ceiling: sandboxCeiling,
            commonCapabilities: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSandboxAvailable: false,
        });

        assert.equal(unavailable.mode, "sandbox-only");
        assert.equal(unavailable.sandboxOnlyRequired, true);
        assert.equal(unavailable.sandboxOnlyReady, false);
        assert.equal(unavailable.startAllowedBySandboxPolicy, false);
        assert.equal(unavailable.denialCode, "SANDBOX_UNAVAILABLE");
        assert.equal(hasPeerStartMaterials(sandboxCeiling, unavailable.sandboxOnlyReady), false);
        assertPeerError(
            () => assertSandboxOnlyStartAllowed(unavailable),
            "SANDBOX_UNAVAILABLE",
            503,
        );
    });

    it("keeps normal links unchanged and prevents remote capability claims from widening normal links", () => {
        const normalNoFolders = {
            reach: "own" as const,
            folders: [] as const,
            models: [MODEL] as const,
        };
        const normalWithFolders = {
            reach: "all" as const,
            folders: ["repo"] as const,
            models: [MODEL] as const,
            sandboxOnly: false,
        };

        const negotiated = negotiateSandboxOnlyMode({
            ceiling: normalNoFolders,
            commonCapabilities: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            remoteAdvertised: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSupported: [PEER_CAPABILITY_SANDBOX_ONLY_V1],
            localSandboxAvailable: false,
        });

        assert.deepEqual(negotiated, {
            mode: "normal",
            sandboxOnlyRequired: false,
            sandboxOnlyReady: false,
            startAllowedBySandboxPolicy: true,
            denialCode: null,
            denialReason: null,
        });

        // Remote capability claim NEVER lets a normal link start without bound host folders.
        assert.equal(hasPeerStartMaterials(normalNoFolders, true), false);
        assert.equal(hasPeerStartMaterials(normalWithFolders, false), true);
        assert.equal(hasPeerStartMaterials({ ...sandboxCeiling, models: [] }, true), false);
    });
});

describe("peer sandbox-only start request validation, intent hashing, and redacted receipt summary", () => {
    it("accepts valid sandbox-only start requests and rejects host folder, worktree, missing sandbox, and arbitrary fields", () => {
        const normalized = validatePeerStartSandboxRequest(
            {
                sandbox: true,
                model: MODEL,
                message: "Run tests in isolation",
                title: "Isolated run",
                thinking: "medium",
            },
            true,
        );

        assert.equal(isPeerSandboxStartPayload(normalized), true);
        assert.deepEqual(normalized, {
            sandbox: true,
            model: MODEL,
            message: "Run tests in isolation",
            title: "Isolated run",
            thinking: "medium",
            worktree: false,
        });
        assert.equal("folder" in normalized, false);

        // Explicit worktree: false is normalized identically.
        const withWorktreeFalse = validatePeerStartSandboxRequest(
            {
                sandbox: true,
                model: MODEL,
                message: "Hello",
                worktree: false,
            },
            true,
        );

        assert.equal(withWorktreeFalse.worktree, false);

        // Old/unaware client sending folder without sandbox: true -> REFUSED (never falls back to host!).
        assertPeerError(
            () =>
                validatePeerStartSandboxRequest(
                    { folder: "repo", model: MODEL, message: "Hello" },
                    true,
                ),
            "CAPABILITY_REQUIRED",
            403,
        );

        // Missing sandbox altogether -> REFUSED.
        assertPeerError(
            () => validatePeerStartSandboxRequest({ model: MODEL, message: "Hello" }, true),
            "CAPABILITY_REQUIRED",
            403,
        );

        // sandbox: false or non-boolean -> REFUSED.
        assertPeerError(
            () =>
                validatePeerStartSandboxRequest(
                    { sandbox: false, model: MODEL, message: "Hello" },
                    true,
                ),
            "INVALID_INPUT",
            400,
        );
        assertPeerError(
            () =>
                validatePeerStartSandboxRequest(
                    { sandbox: "gondolin", model: MODEL, message: "Hello" },
                    true,
                ),
            "INVALID_INPUT",
            400,
        );

        // Combining sandbox: true with host folder or worktree: true -> REFUSED.
        assertPeerError(
            () =>
                validatePeerStartSandboxRequest(
                    { sandbox: true, folder: "repo", model: MODEL, message: "Hello" },
                    true,
                ),
            "FOLDER_FORBIDDEN",
            403,
        );
        assertPeerError(
            () =>
                validatePeerStartSandboxRequest(
                    { sandbox: true, worktree: true, model: MODEL, message: "Hello" },
                    true,
                ),
            "FOLDER_FORBIDDEN",
            403,
        );

        // Forbidden / arbitrary sandbox or host parameters -> REFUSED fail-closed.
        const forbiddenExtras: ReadonlyArray<Record<string, unknown>> = [
            { sandboxId: SANDBOX_ID },
            { cwd: `gondolin://${SANDBOX_ID}/workspace` },
            { repoUrl: "https://github.com/example/repo.git" },
            { seed: { kind: "git", repoUrl: "https://github.com/example/repo.git" } },
            { networkMode: "full" },
            { allowedHosts: ["example.com"] },
            { mounts: ["/etc:/mnt"] },
            { image: "custom-image" },
            { backend: "qemu" },
        ];

        for (const extra of forbiddenExtras) {
            assertPeerError(
                () =>
                    validatePeerStartSandboxRequest(
                        { sandbox: true, model: MODEL, message: "Hello", ...extra },
                        true,
                    ),
                "INVALID_INPUT",
                400,
            );
        }
    });

    it("refuses sandbox: true on normal links so sandbox mode stays strictly B-selected", () => {
        const normal = validatePeerStartSandboxRequest(
            { folder: "repo", model: MODEL, message: "Hello", worktree: true },
            false,
        );

        assert.equal(isPeerSandboxStartPayload(normal), false);
        assert.deepEqual(normal, {
            folder: "repo",
            model: MODEL,
            message: "Hello",
            worktree: true,
        });

        assertPeerError(
            () =>
                validatePeerStartSandboxRequest(
                    { sandbox: true, model: MODEL, message: "Hello" },
                    false,
                ),
            "WORKSPACE_FORBIDDEN",
            403,
        );
        assertPeerError(
            () =>
                validatePeerStartSandboxRequest(
                    { sandbox: true, folder: "repo", model: MODEL, message: "Hello" },
                    undefined,
                ),
            "WORKSPACE_FORBIDDEN",
            403,
        );
        assertPeerError(
            () =>
                validatePeerStartSandboxRequest(
                    { sandbox: false, folder: "repo", model: MODEL, message: "Hello" },
                    false,
                ),
            "INVALID_INPUT",
            400,
        );
    });

    it("validates full HTTP wire start bodies for both modes", () => {
        const sandboxWire = validatePeerStartWireBody(
            {
                operationKey: OP_KEY,
                sandbox: true,
                model: MODEL,
                message: "Run build",
            },
            true,
        );

        assert.equal(sandboxWire.op, "start");
        assert.equal(sandboxWire.operationKey, OP_KEY);
        assert.equal(isPeerSandboxStartPayload(sandboxWire.payload), true);

        const normalWire = validatePeerStartWireBody(
            {
                operationKey: OP_KEY,
                folder: "repo",
                model: MODEL,
                message: "Run build",
            },
            false,
        );

        assert.equal(normalWire.op, "start");
        assert.equal(isPeerSandboxStartPayload(normalWire.payload), false);

        assertPeerError(
            () =>
                validatePeerStartWireBody(
                    {
                        operationKey: "bad-key",
                        sandbox: true,
                        model: MODEL,
                        message: "Run build",
                    },
                    true,
                ),
            "INVALID_INPUT",
            400,
        );
        assertPeerError(
            () =>
                validatePeerStartWireBody(
                    {
                        operationKey: OP_KEY,
                        sandbox: true,
                        sandboxId: SANDBOX_ID,
                        model: MODEL,
                        message: "Run build",
                    },
                    true,
                ),
            "INVALID_INPUT",
            400,
        );
    });

    it("produces deterministic, mode-separated start intent hashes while preserving legacy normal hashes", () => {
        const normalPayload = validatePeerStartSandboxRequest(
            { folder: "sandbox", model: MODEL, message: "Hello", title: "T", thinking: "low" },
            false,
        );
        const sandboxPayload = validatePeerStartSandboxRequest(
            { sandbox: true, model: MODEL, message: "Hello", title: "T", thinking: "low" },
            true,
        );

        assert.equal(isPeerSandboxStartPayload(normalPayload), false);

        // Exact backward-compatibility check against admission-codec.ts for normal starts.
        if (!isPeerSandboxStartPayload(normalPayload)) {
            assert.equal(
                hashPeerStartIntent(OP_KEY, normalPayload, "person"),
                hashPeerMutationIntent(
                    { op: "start", operationKey: OP_KEY, payload: normalPayload },
                    "person",
                ),
            );
            assert.equal(
                hashPeerStartIntent(OP_KEY, normalPayload, "agent"),
                hashPeerMutationIntent(
                    { op: "start", operationKey: OP_KEY, payload: normalPayload },
                    "agent",
                ),
            );
        }

        const sandboxHash1 = hashPeerStartIntent(OP_KEY, sandboxPayload, "person");
        const sandboxHash2 = hashPeerStartIntent(OP_KEY, sandboxPayload, "person");
        const sandboxAgentHash = hashPeerStartIntent(OP_KEY, sandboxPayload, "agent");
        const normalHash = hashPeerStartIntent(OP_KEY, normalPayload, "person");

        assert.equal(sandboxHash1, sandboxHash2);
        assert.notEqual(sandboxHash1, normalHash);
        assert.notEqual(sandboxHash1, sandboxAgentHash);
        assert.notEqual(sandboxAgentHash, hashPeerStartIntent(OP_KEY, normalPayload, "agent"));
    });

    it("redacts wire start summaries to { sandboxed: true } without leaking B-internal sandboxId", () => {
        const binding = createPeerSandboxBinding({
            sandboxId: SANDBOX_ID,
            linkId: LINK_A,
            operationKey: SHA256_KEY,
        });

        assert.deepEqual(buildPeerSandboxStartSummary(undefined), {});

        const summary = buildPeerSandboxStartSummary(binding);

        assert.deepEqual(summary, { sandboxed: true });
        assert.deepEqual(Object.keys(summary), ["sandboxed"]);
        assert.equal(JSON.stringify(summary).includes(SANDBOX_ID), false);
        assert.equal(JSON.stringify(summary).includes(LINK_A), false);

        assert.equal(validatePeerStartSandboxedFlag(undefined), undefined);
        assert.equal(validatePeerStartSandboxedFlag(true), true);
        assertPeerError(() => validatePeerStartSandboxedFlag(false), "INVALID_INPUT", 400);
        assertPeerError(() => validatePeerStartSandboxedFlag("true"), "INVALID_INPUT", 400);
    });
});

describe("PeerSandboxBinding validation and narrow isPeerOwnedSandboxCwd fence exception", () => {
    const validBinding = createPeerSandboxBinding({
        sandboxId: SANDBOX_ID,
        linkId: LINK_A,
        operationKey: SHA256_KEY,
    });
    const ownOrigin = createPeerOrigin(LINK_A);
    const foreignOrigin = createPeerOrigin(LINK_B);
    const validCwd = `gondolin://${SANDBOX_ID}/workspace`;

    it("validates strict offline Gondolin bindings and rejects malformed or non-offline bindings", () => {
        assert.deepEqual(validatePeerSandboxBinding(validBinding), {
            kind: "gondolin",
            sandboxId: SANDBOX_ID,
            linkId: LINK_A,
            operationKey: SHA256_KEY,
            networkMode: "off",
        });

        // Accepts canonical <issuedAtMs>.<id> and bounded ASCII operation keys too.
        assert.equal(
            validatePeerSandboxBinding({ ...validBinding, operationKey: OP_KEY }).operationKey,
            OP_KEY,
        );
        assert.equal(
            validatePeerSandboxBinding({ ...validBinding, operationKey: "op-key-1" }).operationKey,
            "op-key-1",
        );

        const badBindings: readonly unknown[] = [
            null,
            "gondolin",
            { ...validBinding, extra: true },
            { ...validBinding, kind: "ssh" },
            { ...validBinding, sandboxId: "abc" },
            { ...validBinding, sandboxId: "-leading-dash" },
            { ...validBinding, sandboxId: "UpperCase1" },
            { ...validBinding, sandboxId: "a".repeat(49) },
            { ...validBinding, sandboxId: "sb/traversal" },
            { ...validBinding, linkId: "short" },
            { ...validBinding, linkId: "A".repeat(32) },
            { ...validBinding, operationKey: "" },
            { ...validBinding, operationKey: "bad key with space" },
            { ...validBinding, operationKey: "../escape" },
            { ...validBinding, operationKey: "k".repeat(129) },
            { ...validBinding, networkMode: "allowlist" },
            { ...validBinding, networkMode: "full" },
            { ...validBinding, networkMode: undefined },
        ];

        for (const bad of badBindings) {
            assertPeerError(() => validatePeerSandboxBinding(bad), "INVALID_INPUT", 400);
        }
    });

    it("matches bindings strictly and never throws on untrusted values", () => {
        assert.equal(
            matchesPeerSandboxBinding(validBinding, {
                linkId: LINK_A,
                sandboxId: SANDBOX_ID,
                operationKey: SHA256_KEY,
                cwd: validCwd,
            }),
            true,
        );
        assert.equal(matchesPeerSandboxBinding(validBinding, { linkId: LINK_B }), false);
        assert.equal(
            matchesPeerSandboxBinding(validBinding, { linkId: LINK_A, sandboxId: "sb-other-02" }),
            false,
        );
        assert.equal(
            matchesPeerSandboxBinding(validBinding, { linkId: LINK_A, operationKey: "other-key" }),
            false,
        );
        assert.equal(
            matchesPeerSandboxBinding(validBinding, { linkId: LINK_A, cwd: "ssh://box/workspace" }),
            false,
        );
        assert.equal(
            matchesPeerSandboxBinding({ ...validBinding, networkMode: "full" }, { linkId: LINK_A }),
            false,
        );
        assert.equal(matchesPeerSandboxBinding(null, { linkId: LINK_A }), false);
        assert.equal(matchesPeerSandboxBinding(validBinding, { linkId: "invalid" }), false);
    });

    it("allows isPeerOwnedSandboxCwd ONLY for exact own-link offline Gondolin workspace binding", () => {
        assert.equal(isPeerOwnedSandboxCwd(validCwd, ownOrigin, validBinding), true);

        // Missing or malformed peerOrigin -> rejected.
        assert.equal(isPeerOwnedSandboxCwd(validCwd, undefined, validBinding), false);
        assert.equal(
            isPeerOwnedSandboxCwd(
                validCwd,
                { linkId: LINK_A, principalId: `peer:${LINK_B}` },
                validBinding,
            ),
            false,
        );
        assert.equal(
            isPeerOwnedSandboxCwd(
                validCwd,
                {
                    linkId: LINK_A,
                    principalId: `peer:${LINK_A}`,
                    extra: 1,
                } as unknown as typeof ownOrigin,
                validBinding,
            ),
            false,
        );

        // Wrong linkId -> rejected.
        assert.equal(isPeerOwnedSandboxCwd(validCwd, foreignOrigin, validBinding), false);

        // Wrong sandboxId / URI scheme / traversal / trailing slash / case / whitespace -> rejected.
        const rejectedCwds: readonly unknown[] = [
            "gondolin://sb-other-99/workspace",
            "ssh://host/workspace",
            `gondolin://${SANDBOX_ID}/workspace/../etc`,
            `gondolin://${SANDBOX_ID}/workspace/sub`,
            `gondolin://${SANDBOX_ID}/workspace/`,
            `gondolin://${SANDBOX_ID}`,
            `GONDOLIN://${SANDBOX_ID}/workspace`,
            ` gondolin://${SANDBOX_ID}/workspace `,
            "/tmp/workspace",
            "",
            null,
        ];

        for (const cwd of rejectedCwds) {
            assert.equal(
                isPeerOwnedSandboxCwd(cwd, ownOrigin, validBinding),
                false,
                `expected cwd ${String(cwd)} to be rejected`,
            );
        }

        // Non-offline networkMode -> rejected.
        assert.equal(
            isPeerOwnedSandboxCwd(validCwd, ownOrigin, {
                ...validBinding,
                networkMode: "allowlist",
            }),
            false,
        );
        assert.equal(
            isPeerOwnedSandboxCwd(validCwd, ownOrigin, {
                ...validBinding,
                networkMode: "full",
            }),
            false,
        );
    });
});
