/**
 * Per-session agent facets (`web.agentFacet`): a module's facet, a file in the module's own folder such as
 * `<module>/agent.ts`, runs in each session's agent process. It is owner-approved trusted code, as a server module is.
 * Its process contains its faults, hangs, and memory, and holds no reference to the server's objects; it is not a
 * sandbox. Types only. Nothing here runs while the `agentFacets` depth flag is off (`depth-flags.ts`).
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Role, SettingValue, ToolCallRef } from "pi-pocket";
import type { KnotCaller, KnotsApi } from "./knots.ts";
import type { AgentData } from "./data.ts";

/** What `ctx.use` gives by default: each method of the service, as an async call. */
export type AgentServiceProxy = Readonly<
    Record<string, (payload?: unknown, signal?: AbortSignal) => Promise<unknown>>
>;

/** `web.agentFacet(entry, options)`. */
export interface AgentFacetOptions {
    /** Load in subagent sessions too (default false). */
    readonly subagents?: boolean;
    /** Mesh services (module name or `cap:<name>`) the facet may call. */
    readonly services?: readonly string[];
    /** Per-call timeout in ms of a tool and of a server call (default 30,000, at most 300,000). */
    readonly timeoutMs?: number;
}

/**
 * A handler of `web.agentRpc`, in the server. It runs only while one of the facet's steps runs in that session. Its
 * value must be JSON; the session's hidden values are replaced in it.
 */
export type AgentRpcHandler = (
    payload: unknown,
    ctx: {
        readonly conversationId: ConversationId;
        /** The person who asked for the turn, while they may still steer the session. */
        readonly requesterId: string;
        /** The role the agent acts with: the lowest of the requester's and of everyone who can see the session. */
        readonly requesterRole: Role;
        /** The tool call. For a section or a hook, `callId` is empty (and `taskId` 0 for a section). */
        readonly request: ToolCallRef;
        /** Ends with the step, at Stop, or at `timeoutMs`. */
        readonly signal: AbortSignal;
    },
) => unknown;

/** The session that a facet runs for. The first load, which reads its tools, has none: `conversationId` is 0. */
export interface AgentFacetSessionInfo {
    readonly conversationId: number;
    readonly cwd: string;
    readonly isSubagent: boolean;
    /** The role the agent acts with, when the facet loaded. */
    readonly requesterRole: Role;
    readonly model: { readonly provider: string; readonly id: string };
}

/** `KnotsApi.query`, `get`, and `invoke`, without the caller: the facet's running tool call is the caller. */
export type FacetKnots = {
    readonly [K in "query" | "get" | "invoke"]: KnotsApi[K] extends (
        request: KnotCaller,
        ...rest: infer A
    ) => infer R
        ? (...rest: A) => R
        : never;
};

/** What a facet's default export gets, in the worker. */
export interface AgentFacetContext {
    readonly module: string;
    readonly revision: string;
    readonly session: AgentFacetSessionInfo;
    /** This module's non-secret settings now. */
    settings(): Readonly<Record<string, SettingValue>>;
    /**
     * Calls this module's `web.agentRpc` handler (also how a facet reaches its store). Only while one of the facet's own
     * steps runs: a tool call, a section, or a hook.
     */
    serverCall<T = unknown>(method: string, payload?: unknown, signal?: AbortSignal): Promise<T>;
    /**
     * Calls an allowed Mesh service (`options.services`).
     * @deprecated Use `ctx.use(service)` (beta 5): this stays a working alias.
     */
    serviceCall<T = unknown>(
        service: string,
        method: string,
        payload?: unknown,
        signal?: AbortSignal,
    ): Promise<T>;
    /**
     * Knots (feature `universalKnots`), as the agent of the facet's running tool call: with the lowest role of the person
     * who asked for the turn and everyone who can see the session. Only in one of the facet's own tool calls, not in a
     * section or a hook. A facet reaches this module's records through `serverCall`.
     */
    readonly knots: FacetKnots;
    /**
     * Beta 5: an allowed service (the manifest's `agent.uses`, or the `services` of `web.agentFacet`), as in the server
     * and the browser: each method is an async call `(payload?, signal?)`, only while one of the facet's steps runs.
     */
    use?<T extends object = AgentServiceProxy>(service: string): T;
    /**
     * Beta 5: reads of the tables that the manifest's `agent.reads` declares, only in the module's own tool calls that
     * the table's `tools` allow, never in a section or a hook (`api/data.ts`). The host checks each read before it
     * reads and again before it answers: the call still runs, its requester may still steer, and the lowest role of
     * everyone who sees the session. Absent with no `agent.reads`.
     */
    readonly data?: AgentData;
    /** The session's own execution environment, in its folder. */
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
    /** 1 to 48 letters, digits, `_` or `-`, first a letter. Becomes `<module>__<name>`, 64 characters at most. */
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
    readonly structuredOutputSchema?: Record<string, unknown>;
    /** Default `"unsafe"`. */
    readonly replay?: "safe" | "unsafe";
    /** Not used yet: code mode treats a facet's tools as any other. */
    readonly direct?: boolean;
    /** `"main"`: not in subagents, also when the facet loads there. Default `"all"`. */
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
    /** Names of tools to hide for the next request. Narrowing only: a name that the host does not offer does nothing. */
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
