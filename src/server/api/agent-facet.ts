/**
 * Track 3 contract: per-session agent facets. A module's facet runs in each session's agent worker process, as
 * owner-approved trusted code (not a security sandbox). Types only. Owned by Track 3 after Day 0. Nothing here runs while
 * the `agentFacets` depth flag is off (`depth-flags.ts`).
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type {
    ConversationRecords,
    RecordSnapshot,
    Role,
    SettingValue,
    ToolCallRef,
} from "pi-pocket";
import type { KnotsApi } from "./knots.ts";
import type { RecordQueryResultV2, RecordQueryV2 } from "./records-v2.ts";

/** `web.agentFacet(entry, options)`. */
export interface AgentFacetOptions {
    /** Load in subagent sessions too (default false). */
    readonly subagents?: boolean;
    /** Mesh services (module name or `cap:<name>`) the facet may call. */
    readonly services?: readonly string[];
    /** This module's record collections, or `"store"`, the facet may reach over RPC. */
    readonly dataAccess?: readonly string[];
    /** Per-call timeout in ms (default 30,000, at most 300,000). */
    readonly timeoutMs?: number;
}

/** A handler of `web.agentRpc`, in the server. */
export type AgentRpcHandler = (
    payload: unknown,
    ctx: {
        readonly conversationId: ConversationId;
        readonly requesterId: string;
        readonly requesterRole: Role;
        readonly request: ToolCallRef;
        readonly signal: AbortSignal;
    },
) => unknown;

export interface AgentFacetSessionInfo {
    readonly conversationId: number;
    readonly cwd: string;
    readonly isSubagent: boolean;
    readonly requesterRole: Role;
    readonly model: { readonly provider: string; readonly id: string };
}

/** What a facet's default export gets, in the worker. */
export interface AgentFacetContext {
    readonly module: string;
    readonly revision: string;
    readonly session: AgentFacetSessionInfo;
    /** This module's non-secret settings now. */
    settings(): Readonly<Record<string, SettingValue>>;
    /** Calls this module's `web.agentRpc` handler (also how a facet reaches its store). */
    serverCall<T = unknown>(method: string, payload?: unknown, signal?: AbortSignal): Promise<T>;
    /** Calls an allowed Mesh service (`options.services`). */
    serviceCall<T = unknown>(
        service: string,
        method: string,
        payload?: unknown,
        signal?: AbortSignal,
    ): Promise<T>;
    /** This module's records, checked by the host against the live requester and audience. */
    records(collection: string): {
        query(query?: RecordQueryV2, signal?: AbortSignal): Promise<RecordQueryResultV2>;
        save(
            revision: string,
            changes: Parameters<ConversationRecords["save"]>[2],
            signal?: AbortSignal,
        ): Promise<RecordSnapshot>;
    };
    readonly knots: Pick<KnotsApi, "query" | "get" | "invoke">;
    /** The session's own execution environment. */
    readonly env: ExecutionEnv;
    /** A line in the server log, never shown to guests. */
    log(message: string): void;
}

export interface AgentFacetToolResult {
    readonly output: string | readonly { type: "text"; text: string }[];
    readonly structuredOutput?: unknown;
    readonly isError?: boolean;
}

export interface AgentFacetTool {
    /** Becomes `<module>__<name>`. */
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly structuredOutputSchema?: Record<string, unknown>;
    /** Default `"unsafe"`. */
    readonly replay?: "safe" | "unsafe";
    readonly direct?: boolean;
    readonly scope?: "main" | "all";
    execute(
        args: Record<string, unknown>,
        call: { readonly callId: string; readonly signal: AbortSignal },
    ): Promise<AgentFacetToolResult>;
}

export interface AgentFacetSection {
    readonly key: string;
    render(input: {
        readonly turnIndex: number;
        readonly cwd: string;
        readonly activeTools: readonly string[];
    }): string | undefined | Promise<string | undefined>;
}

export interface AgentFacetHarness {
    readonly sections?: readonly AgentFacetSection[];
    /** Names of tools to hide for the next turn. Narrowing only. */
    hideTools?(input: {
        readonly tools: readonly { name: string; description: string }[];
        readonly turnIndex: number;
    }): readonly string[] | Promise<readonly string[]>;
    /** A short note for the next model turn (16 KiB at most, defanged). */
    turnContext?(input: {
        readonly turnIndex: number;
    }): string | undefined | Promise<string | undefined>;
    /** May block a tool call; never rewrites it, never bypasses Lancet Guard. */
    beforeTool?(call: {
        readonly name: string;
        readonly args: unknown;
    }): { readonly block: string } | undefined | Promise<{ readonly block: string } | undefined>;
}

export interface AgentFacet {
    readonly tools?: readonly AgentFacetTool[];
    readonly harness?: AgentFacetHarness;
    dispose?(reason: "reload" | "off" | "idle" | "stop"): void | Promise<void>;
}

/** The shape of a facet file. */
export type AgentFacetModule = {
    default(ctx: AgentFacetContext): AgentFacet | Promise<AgentFacet>;
};
