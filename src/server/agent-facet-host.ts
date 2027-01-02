/**
 * The server side of agent facets (`web.agentFacet`): each module's facet as a Pi Durable extension whose tools,
 * sections, and hooks run in the session's agent process (`agent-facet-worker.ts`).
 *
 * - A version goes live once its facet loaded in a process of its own, with no session, and gave its tools: those are what
 *   Durable offers. A staged change whose facet fails there does not go live. A session loads the facet at its first
 *   step, and a newer version at its next step after it went live: a step that runs finishes on the version it began on.
 * - The host stays in charge: Lancet Guard, approvals, and steering run in the server as for any tool. A facet only
 *   narrows: it hides tools for a turn, and can block a call, never change one.
 * - A facet that hangs or crashes its process twice in 5 minutes is quarantined for that session, and the owner hears.
 * - Beta 5 (design §2.5): with a manifest, the facet's tools are the ones that `agent.tools` lists. A served tool that is
 *   not listed fails the version's load check; a listed one that is not served answers `feature_unavailable`, and the
 *   owner hears once. `agent.reads` gives the facet `ctx.data`, which reads through `app.data.agentRead`.
 * - Facet code is the owner's trusted code. Its process contains faults, hangs, and memory: it is not a sandbox.
 */
import type { Context } from "@earendil-works/chord/context";
import {
    type ConversationId,
    defineExtension,
    type Extension,
    GenerationTask,
    hook,
    type PromptInput,
    type Registry,
    type TaskId,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type ToolRegistration,
    ToolTask,
} from "@earendil-works/pi-durable";
import type { ToolCallRef } from "../../types/pocket.d.ts";
import { FACET_LIMITS, type FacetManifest } from "./agent-facet-worker.ts";
import { facetCopy, facetDigest, facetFiles, fromDisk } from "./agent-facet-loader.ts";
import { agentRole, FacetRpc, type FacetPeople } from "./agent-facet-rpc.ts";
import type { FacetAsk, FacetSession } from "./agent-frames.ts";
import {
    type AgentProcess,
    type AgentProcesses,
    CallLost,
    CallStopped,
    type FacetSay,
} from "./agent-process.ts";
import type { AgentFacetOptions, AgentRpcHandler } from "./api/agent-facet.ts";
import type { KnotsApi } from "./api/knots.ts";
import type { ModuleManifest } from "./api/manifest.ts";
import { clip, defang } from "./api/fence.ts";
import type { DataService } from "./data-web.ts";
import { describe, FeatureUnavailable } from "./errors.ts";
import type { WebPart } from "./extension-web.ts";
import { readManifest } from "./module-manifest.ts";
import type { Staged } from "./staged-dropins.ts";

/** Times and counts; tests make them small. */
export const FACET_HOST_LIMITS = {
    /** A load, a section, or a hook must answer within this long. */
    stepMs: FACET_LIMITS.setupMs + 1000,
    /** A tool call's own limit, unless `timeoutMs` says otherwise, and at most. */
    toolMs: 30_000,
    maxToolMs: 300_000,
    /** Hangs or crashes of one facet in one session, within `strikeMs`, that quarantine it there. */
    strikes: 2,
    strikeMs: 5 * 60_000,
    /** A version's registration waits this long to go live, then gives up. */
    settleMs: 120_000,
    sectionChars: 16 * 1024,
    noteChars: 16 * 1024,
};

/** Where `web.agentFacet` keeps what one version of a module registered (`WebPart.depth`). */
export const FACET_KEY = "agentFacets";

export type FacetOptions = {
    readonly subagents: boolean;
    readonly services: readonly string[];
    readonly timeoutMs: number;
};

/** What one version of a module registered. */
export interface FacetRegistration {
    readonly module: string;
    readonly file: string;
    readonly directory: string;
    readonly part: WebPart;
    facet: { readonly entry: string; readonly options: FacetOptions } | undefined;
    rpc: Readonly<Record<string, AgentRpcHandler>> | undefined;
    /** The module's settings that are not secret, now. */
    readonly settings: () => Record<string, unknown>;
    gone: boolean;
}

/** The checked options of `web.agentFacet`. */
export function facetOptions(options: AgentFacetOptions | undefined): FacetOptions {
    const given = options ?? {};

    if (typeof given !== "object") {
        throw new TypeError("The options of web.agentFacet must be an object");
    }

    const names = (value: unknown, what: string): readonly string[] => {
        if (value === undefined) {
            return [];
        }

        if (
            !Array.isArray(value) ||
            value.length > 64 ||
            !value.every((name) => typeof name === "string" && name !== "")
        ) {
            throw new TypeError(`${what} of web.agentFacet must be a list of at most 64 names`);
        }

        return Object.freeze([...value] as string[]);
    };

    const timeoutMs = given.timeoutMs ?? FACET_HOST_LIMITS.toolMs;

    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > FACET_HOST_LIMITS.maxToolMs) {
        throw new TypeError(
            `timeoutMs of web.agentFacet must be a whole number of ms from 1 to ${FACET_HOST_LIMITS.maxToolMs}`,
        );
    }

    if (given.subagents !== undefined && typeof given.subagents !== "boolean") {
        throw new TypeError("subagents of web.agentFacet must be true or false");
    }

    return Object.freeze({
        subagents: given.subagents === true,
        services: names(given.services, "services"),
        timeoutMs,
    });
}

/** One version of a facet that went live. */
interface FacetVersion {
    readonly reg: FacetRegistration;
    readonly entry: string;
    readonly options: FacetOptions;
    readonly generation: number;
    readonly digest: string;
    /** The entry of its copy (`agent-facet-loader.ts`). */
    readonly path: string;
    readonly manifest: FacetManifest;
    /** What the module's manifest (`pocket.json`) says of its agent entry; none for a beta 4 module. */
    readonly declared: Declared | undefined;
}

/** The module manifest's `agent` block, as the facet host uses it (beta 5 design §2.5). */
interface Declared {
    /** `agent.tools`: the tools that are the module's own. A served tool not listed here fails the load check. */
    readonly tools: readonly string[];
    /** Listed tools that the facet does not serve: a call answers `feature_unavailable`. */
    readonly unserved: readonly string[];
    /** `agent.uses`: services that `ctx.use` may call, besides the options' `services`. */
    readonly uses: readonly string[];
    /** `agent.reads` names a table: the facet gets `ctx.data`. */
    readonly reads: boolean;
}

/** The manifest of the version that `reg` registered: its staged files while it is tried, else its folder. */
function manifestOf(reg: FacetRegistration): ModuleManifest | undefined {
    const { module, directory, file, part } = reg;
    // A staged version's files, or the manifest that the check before its import read: never the disk later.
    const files = part.staged ?? part.checked;
    const staged = files === undefined ? undefined : ({ file, files } as unknown as Staged);

    return readManifest({ module, directory, file, ...(staged && { staged }) });
}

/** What the manifest declares of the agent entry, or undefined with no manifest (the beta 4 path). */
function declaredOf(manifest: ModuleManifest | undefined): Omit<Declared, "unserved"> | undefined {
    if (manifest === undefined) {
        return undefined;
    }

    return {
        tools: [...(manifest.agent?.tools ?? [])],
        uses: [...(manifest.agent?.uses ?? [])],
        reads: Object.keys(manifest.agent?.reads ?? {}).length > 0,
    };
}

/** The services that a facet may call: its options' `services`, and the manifest's `agent.uses`. */
function servicesOf(options: FacetOptions, declared: Declared | undefined): readonly string[] {
    return [...new Set([...options.services, ...(declared?.uses ?? [])])];
}

/** A session as the facets see it. */
export interface FacetSessionFacts {
    readonly cwd: string;
    readonly isSubagent: boolean;
    /** An isolated workspace or session: no facet there. */
    readonly isolated: boolean;
}

export interface FacetHostDeps {
    /** The folder of the facets' copies. */
    readonly folder: string;
    readonly processes: AgentProcesses;
    /** Where the facets' extensions go. Without it, facets load but Pi gets none of their tools. */
    readonly registry: Registry | undefined;
    /** The version of a module that runs now, and the services modules offer. */
    readonly webs: {
        live(file: string): WebPart | undefined;
        serviceOf(name: string): unknown;
    };
    readonly people: FacetPeople;
    /** `host.knots`, while knots are on: a facet's `ctx.knots` calls it as the agent of its tool call. */
    knots?(): KnotsApi | undefined;
    /** The app's data engine (`app.data`): a facet's `ctx.data` reads through it. */
    data?(): DataService | undefined;
    session(id: ConversationId): FacetSessionFacts;
    redact(text: string, id: ConversationId): string;
    log(line: string): void;
    /** A line for the owner. */
    notice(message: string): void;
}

/** What a session's process has of a facet. */
type Loaded = { readonly generation: number; readonly ready: Promise<void> };

type Model = { provider: string; id: string };

const NO_MODEL: Model = { provider: "", id: "" };
/** The task of a step that no tool call or turn of its own stands for: a load or a section. */
const NO_TASK = 0 as unknown as TaskId;

/** A tool's error, as the model reads it. */
const failed = (message: string): ToolExecutionResult => ({
    output: [{ type: "text", text: message }],
    isError: true,
});

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** The name of a tool in a request body, in the forms the providers use. */
function bodyToolName(tool: unknown): unknown {
    if (!isObject(tool)) {
        return undefined;
    }

    return (
        tool.name ??
        (isObject(tool.function) ? tool.function.name : undefined) ??
        (isObject(tool.toolSpec) ? tool.toolSpec.name : undefined)
    );
}

function keptTools(tools: unknown[], hidden: ReadonlySet<string>): unknown[] | undefined {
    let removed = false;
    const kept = tools.flatMap((tool) => {
        if (isObject(tool) && Array.isArray(tool.functionDeclarations)) {
            const declared = tool.functionDeclarations as unknown[];
            const left = declared.filter((each) => !hidden.has(bodyToolName(each) as string));

            if (left.length === declared.length) {
                return [tool];
            }

            removed = true;

            return left.length === 0 ? [] : [{ ...tool, functionDeclarations: left }];
        }

        if (hidden.has(bodyToolName(tool) as string)) {
            removed = true;

            return [];
        }

        return [tool];
    });

    return removed ? kept : undefined;
}

/**
 * A provider's request body without the tools in `hidden`, or undefined when it has none of them. It only takes tools
 * away: whatever the facet says, no tool comes back that the host left out.
 */
export function withoutTools(payload: unknown, hidden: ReadonlySet<string>): unknown {
    if (!isObject(payload) || hidden.size === 0) {
        return undefined;
    }

    let changed: Record<string, unknown> | undefined;

    for (const [holder, key] of [
        [payload, "tools"],
        [payload.config, "tools"],
        [payload.toolConfig, "tools"],
    ] as const) {
        if (!isObject(holder) || !Array.isArray(holder[key])) {
            continue;
        }

        const kept = keptTools(holder[key] as unknown[], hidden);

        if (kept === undefined) {
            continue;
        }

        changed ??= { ...payload };

        if (holder === payload) {
            changed[key] = kept;
        } else {
            const name = holder === payload.config ? "config" : "toolConfig";

            changed[name] = { ...holder, [key]: kept };
        }
    }

    return changed;
}

export class AgentFacetHost {
    readonly #deps: FacetHostDeps;
    readonly rpc: FacetRpc;
    /** The version of each module that runs now. */
    readonly #live = new Map<string, FacetVersion>();
    /** The installed extension of each module, and what it was made from. */
    readonly #installed = new Map<
        string,
        {
            extension: Extension;
            offered: { manifest: FacetManifest; unserved: readonly string[] };
        }
    >();
    /** A version made ready before it went live (a staged change). */
    readonly #prepared = new WeakMap<FacetRegistration, FacetVersion>();
    /** The newest trial of each module (a staged change), by module. */
    readonly #trials = new Map<string, FacetRegistration>();
    readonly #generations = new Map<string, number>();
    /** Each module's changes, one after the other. */
    readonly #syncs = new Map<string, Promise<void>>();
    readonly #loaded = new WeakMap<AgentProcess, Map<string, Loaded>>();
    /** The processes that loaded a module's facet. */
    readonly #holders = new Map<string, Set<AgentProcess>>();
    /** Hangs and crashes, by session and module; those quarantined there. */
    readonly #strikes = new Map<string, number[]>();
    readonly #quarantined = new Set<string>();
    /** One strike for each facet when a process goes. */
    readonly #struck = new WeakMap<AgentProcess, Set<string>>();
    /** The tools a facet hid for the session's current request, by module. */
    readonly #hidden = new Map<ConversationId, Map<string, ReadonlySet<string>>>();
    /** Model requests prepared for each session, by module: `turnIndex`. */
    readonly #turns = new Map<string, number>();
    /** Listed tools that no facet served, by module: the owner hears of each once. */
    readonly #told = new Set<string>();
    #probes = 0;
    #closed = false;
    #unregistered = false;

    constructor(deps: FacetHostDeps) {
        this.#deps = deps;
        this.rpc = new FacetRpc({
            people: deps.people,
            handlers: (module) => this.#live.get(module)?.reg.rpc,
            services: (module) => {
                const version = this.#live.get(module);

                return version === undefined ? [] : servicesOf(version.options, version.declared);
            },
            service: (name) => deps.webs.serviceOf(name),
            knots: () => deps.knots?.(),
            data: () => deps.data?.(),
            redact: (text, id) => deps.redact(text, id),
        });
    }

    // ─── Versions ───────────────────────────────────────────────────────────

    /** A version of a module registered a facet or RPC handlers: it counts once it runs. */
    registered(reg: FacetRegistration): void {
        if (reg.part.staged !== undefined) {
            this.#trials.set(reg.module, reg);
        }

        const until = Date.now() + FACET_HOST_LIMITS.settleMs;

        const look = () => {
            if (this.#closed || reg.gone) {
                return;
            }

            if (this.#deps.webs.live(reg.file) === reg.part) {
                void this.sync(reg.module, reg.file);
            } else if (Date.now() < until) {
                setTimeout(look, 25).unref();
            }
        };

        setTimeout(look, 0).unref();
    }

    /** Bring the facet of `module` in line with the version that runs now. */
    sync(module: string, file = `${module}.ts`): Promise<void> {
        const next = (this.#syncs.get(module) ?? Promise.resolve())
            .then(() => this.#sync(module, file))
            .catch((error: unknown) => this.#deps.log(describe(error)));

        this.#syncs.set(module, next);

        return next;
    }

    async #sync(module: string, file: string): Promise<void> {
        if (this.#closed) {
            return;
        }

        const reg = this.#deps.webs.live(file)?.depth.get(FACET_KEY) as
            FacetRegistration | undefined;
        const current = this.#live.get(module);

        if (reg?.facet === undefined) {
            if (current !== undefined) {
                this.#remove(module, "off");
            }

            return;
        }

        if (current?.reg === reg) {
            return;
        }

        const version = this.#prepared.get(reg) ?? (await this.prepare(reg));

        // Another version may run by now.
        if (this.#deps.webs.live(file)?.depth.get(FACET_KEY) !== reg || this.#closed) {
            return;
        }

        // Only its own trial ends: a newer version's trial that started meanwhile stays, so its facet still loads first.
        if (this.#trials.get(module) === reg) {
            this.#trials.delete(module);
        }

        this.#live.set(module, version);
        this.#install(module, version.manifest, version.declared?.unserved ?? []);
        this.#tell(module, version.declared?.unserved ?? []);
        this.#deps.log(
            `The agent facet of ${module} runs, revision ${version.digest.slice(0, 12)} (generation ${version.generation}).`,
        );
    }

    /**
     * Check a version's facet and load it once in a process of its own, with no session, for its tools. `read` gives a
     * file of the drop-in folder: from disk, or a staged change's.
     */
    async prepare(
        reg: FacetRegistration,
        read: (path: string) => Buffer | undefined = fromDisk(reg.directory),
    ): Promise<FacetVersion> {
        const { module } = reg;
        const facet = reg.facet!;
        const files = facetFiles(module, facet.entry, read);
        const digest = facetDigest(files);
        const current = this.#live.get(module);
        const declared = declaredOf(manifestOf(reg));

        // `ctx.data` is there from the load on: a change of `agent.reads` loads a new generation.
        if (current?.digest === digest && current.declared?.reads === declared?.reads) {
            // The same bytes: the same generation and tools, with this version's handlers, settings and manifest.
            const same = {
                ...current,
                reg,
                options: facet.options,
                declared: checkServed(module, current.manifest, declared),
            };

            this.#prepared.set(reg, same);

            return same;
        }

        const path = facetCopy(this.#deps.folder, digest, facet.entry, files);
        const generation = (this.#generations.get(module) ?? 0) + 1;
        const probe = `facet-probe-${++this.#probes}`;
        let manifest: FacetManifest;

        try {
            manifest = (await this.#deps.processes.facet(
                probe,
                {
                    op: "load",
                    module,
                    generation,
                    revision: digest,
                    entry: path,
                    session: {
                        conversationId: 0,
                        cwd: this.#deps.folder,
                        isSubagent: false,
                        requesterRole: "viewer",
                        model: NO_MODEL,
                    },
                    settings: reg.settings(),
                    data: declared?.reads === true,
                },
                AbortSignal.timeout(FACET_HOST_LIMITS.stepMs),
            )) as FacetManifest;
        } catch (error) {
            throw new Error(
                error instanceof CallStopped
                    ? `The agent facet of ${module} did not give its tools within ${FACET_HOST_LIMITS.stepMs / 1000} s.`
                    : `The agent facet of ${module} does not load: ${describe(error)}`,
            );
        } finally {
            void this.#deps.processes.end(probe);
        }

        for (const tool of manifest.tools) {
            if (`${module}__${tool.name}`.length > 64) {
                throw new Error(
                    `The tool ${module}__${tool.name} has a name of more than 64 characters: give it a shorter name.`,
                );
            }
        }

        // The load check of beta 5: with a manifest, the tools that the facet serves are the listed ones.
        const checked = checkServed(module, manifest, declared);

        this.#generations.set(module, generation);

        const version: FacetVersion = {
            reg,
            entry: facet.entry,
            options: facet.options,
            generation,
            digest,
            path,
            manifest,
            declared: checked,
        };

        this.#prepared.set(reg, version);

        return version;
    }

    /** The newest staged trial of `module`, if it registered a facet. */
    trial(module: string): FacetRegistration | undefined {
        const reg = this.#trials.get(module);

        return reg?.facet === undefined || reg.gone ? undefined : reg;
    }

    /** A version of a module goes. Off: each session's process lets go of its facet. */
    disposed(module: string, reason: "reload" | "off" | "stop"): void {
        if (reason === "stop") {
            return;
        }

        // Off: no version runs, so the facet goes. Reload: the new version's, if any, takes its place.
        void this.sync(module);
    }

    #remove(module: string, reason: "off" | "stop"): void {
        this.#live.delete(module);

        const installed = this.#installed.get(module);

        if (installed !== undefined) {
            this.#installed.delete(module);
            this.#registry((registry) => registry.uninstall(installed.extension));
        }

        for (const process of this.#holders.get(module) ?? []) {
            this.#loaded.get(process)?.delete(module);

            if (process.ended === undefined) {
                this.#deps.processes
                    .facet(
                        process.name,
                        { op: "dispose", module, reason },
                        AbortSignal.timeout(FACET_LIMITS.disposeMs + 500),
                        { process },
                    )
                    .catch(() => {});
            }
        }

        this.#holders.delete(module);
    }

    /** Change the registry, after a change of several modules that runs now. */
    #registry(change: (registry: Registry) => void): void {
        const registry = this.#deps.registry;

        if (registry === undefined) {
            if (!this.#unregistered) {
                this.#unregistered = true;
                this.#deps.log("Agent facets have no registry here: Pi gets none of their tools.");
            }

            return;
        }

        const attempt = (tries: number) => {
            try {
                change(registry);
            } catch (error) {
                if (tries < 40) {
                    setTimeout(() => attempt(tries + 1), 25).unref();
                } else {
                    this.#deps.log(`The agent facets' tools did not change: ${describe(error)}`);
                }
            }
        };

        attempt(0);
    }

    /** The module's extension in Durable, made again only when what it offers changed. */
    #install(module: string, manifest: FacetManifest, unserved: readonly string[]): void {
        const before = this.#installed.get(module);
        const offered = { manifest, unserved };

        if (before !== undefined && JSON.stringify(before.offered) === JSON.stringify(offered)) {
            return;
        }

        const extension = this.extension(module, manifest, unserved);

        this.#installed.set(module, { extension, offered });
        this.#registry((registry) => registry.install(extension));
    }

    /** The owner hears once of each listed tool that the facet does not serve. */
    #tell(module: string, unserved: readonly string[]): void {
        const fresh = unserved.filter((name) => !this.#told.has(`${module}\0${name}`));

        if (fresh.length === 0) {
            return;
        }

        fresh.forEach((name) => this.#told.add(`${module}\0${name}`));
        this.#deps.notice(
            `The agent entry of ${module} does not serve ${fresh.map((name) => `${module}__${name}`).join(", ")}, which its manifest lists in agent.tools: a call to it answers feature_unavailable.`,
        );
    }

    // ─── The extension ──────────────────────────────────────────────────────

    /**
     * The extension that stands for a facet in Durable: its calls go to the session's process. `unserved`: tools that
     * the manifest lists and the facet does not serve. They stay the module's, hidden from the model, and a call
     * answers `feature_unavailable`.
     */
    extension(
        module: string,
        manifest: FacetManifest,
        unserved: readonly string[] = [],
    ): Extension {
        const sections = manifest.sections.map((key) => ({
            key: `facet-${module.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}-${key}`,
            render: (input: PromptInput, context: Context) =>
                this.#render(module, key, input, context),
        }));
        const tools = manifest.tools.map((tool): ToolRegistration => ({
            name: `${module}__${tool.name}`,
            description: tool.description,
            parameters: tool.parameters,
            replay: tool.replay,
            ...(tool.structuredOutputSchema === undefined
                ? {}
                : { structuredOutputSchema: tool.structuredOutputSchema }),
            execute: (args, api, context) => this.#callTool(module, tool.name, args, api, context),
        }));
        const missing = unserved.map((name): ToolRegistration => ({
            name: `${module}__${name}`,
            description: `Not available: the agent entry of ${module} does not serve it.`,
            parameters: { type: "object", properties: {} },
            replay: "safe",
            execute: () =>
                Promise.resolve(
                    failed(
                        new FeatureUnavailable(
                            `${module}__${name}`,
                            `the agent entry of ${module} does not serve this tool`,
                        ).message,
                    ),
                ),
        }));
        const hiddenAlways = new Set(missing.map((tool) => tool.name));

        return defineExtension({
            name: `agent-facet:${module}`,
            tools: [...tools, ...missing],
            sections,
            hooks: [
                hook(GenerationTask, {
                    beforeRequest: async (request, api, context) => {
                        const note = await this.#beforeRequest(
                            module,
                            api.conversationId,
                            api.taskId,
                            () => api.agent(context),
                            context,
                        );

                        return note === undefined
                            ? undefined
                            : {
                                  messages: [
                                      ...request.messages,
                                      {
                                          role: "user" as const,
                                          content: [{ type: "text" as const, text: note }],
                                          timestamp: Date.now(),
                                      },
                                  ],
                              };
                    },
                    beforeProviderRequest: (request, api) => {
                        const turn = this.#hidden.get(api.conversationId)?.get(module);
                        const hidden =
                            hiddenAlways.size === 0
                                ? turn
                                : new Set([...(turn ?? []), ...hiddenAlways]);
                        const payload =
                            hidden === undefined
                                ? undefined
                                : withoutTools(request.payload, hidden);

                        return payload === undefined ? undefined : { payload };
                    },
                }),
                hook(ToolTask, {
                    beforeTool: (call, api, context) =>
                        this.#beforeTool(module, call, api.conversationId, api.taskId, context),
                }),
            ],
        });
    }

    // ─── Sessions ───────────────────────────────────────────────────────────

    #key(id: ConversationId, module: string): string {
        return `${String(id)}\0${module}`;
    }

    /** Why the facet of `version` does not run in session `id`, or undefined when it does. */
    #unavailable(id: ConversationId, version: FacetVersion): string | undefined {
        const session = this.#deps.session(id);

        if (session.isolated) {
            return `The agent facet of ${version.reg.module} does not run in an isolated workspace.`;
        }

        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(session.cwd)) {
            return `The agent facet of ${version.reg.module} runs only in a folder of this machine.`;
        }

        if (session.isSubagent && !version.options.subagents) {
            return `The agent facet of ${version.reg.module} does not run in subagents.`;
        }

        if (this.#quarantined.has(this.#key(id, version.reg.module))) {
            return `The agent facet of ${version.reg.module} hung or crashed twice, so it is off in this session.`;
        }

        return undefined;
    }

    /** Whether the facet of `module` is quarantined in session `id`. */
    quarantined(id: ConversationId, module: string): boolean {
        return this.#quarantined.has(this.#key(id, module));
    }

    #facts(id: ConversationId, model: Model): FacetSession {
        const session = this.#deps.session(id);

        return {
            conversationId: Number(id),
            cwd: session.cwd,
            isSubagent: session.isSubagent,
            requesterRole: agentRole(this.#deps.people, id)?.role ?? "viewer",
            model,
        };
    }

    /** The process of session `id`, with the facet of `version` loaded. */
    async #ready(
        id: ConversationId,
        version: FacetVersion,
        model: () => Promise<Model>,
        signal: AbortSignal | undefined,
    ): Promise<AgentProcess> {
        const { module } = version.reg;
        const process = this.#deps.processes.processOf(Number(id));
        let loaded = this.#loaded.get(process);

        if (loaded === undefined) {
            loaded = new Map();
            this.#loaded.set(process, loaded);
        }

        let mine = loaded.get(module);

        if (mine === undefined || mine.generation < version.generation) {
            const before = mine;
            const modules = loaded;
            const entry: Loaded = {
                generation: version.generation,
                ready: this.#load(id, process, version, before, model, signal),
            };

            mine = entry;
            modules.set(module, entry);
            // A failed load is not kept: the next step of the session tries again.
            entry.ready.catch(() => {
                if (modules.get(module) === entry) {
                    modules.delete(module);
                }
            });

            let holders = this.#holders.get(module);

            if (holders === undefined) {
                holders = new Set();
                this.#holders.set(module, holders);
            }

            holders.add(process);
            void process.gone.then(() => holders.delete(process));
        }

        await mine.ready;

        return process;
    }

    async #load(
        id: ConversationId,
        process: AgentProcess,
        version: FacetVersion,
        before: Loaded | undefined,
        model: () => Promise<Model>,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        const { module } = version.reg;

        try {
            const manifest = (await this.#step(
                id,
                process,
                module,
                {
                    op: "load",
                    module,
                    generation: version.generation,
                    revision: version.digest,
                    entry: version.path,
                    session: this.#facts(id, await model().catch(() => NO_MODEL)),
                    settings: version.reg.settings(),
                    data: version.declared?.reads === true,
                },
                signal,
                { conversationId: id, taskId: NO_TASK, callId: "" },
                FACET_HOST_LIMITS.stepMs,
            )) as FacetManifest;
            const names = (each: FacetManifest) => each.tools.map((tool) => tool.name).join();

            if (names(manifest) !== names(version.manifest)) {
                this.#deps.log(
                    `The agent facet of ${module} gave other tools in session ${String(id)} than at its start: Pi gets the tools it gave at its start.`,
                );
            }
        } catch (error) {
            // A failed load of a newer version leaves the one before running.
            if (before !== undefined && !(error instanceof CallLost)) {
                try {
                    await before.ready;
                    this.#deps.log(
                        `The new version of the agent facet of ${module} did not load in session ${String(id)}, so the one before runs there: ${describe(error)}`,
                    );

                    return;
                } catch {
                    // That one did not load either.
                }
            }

            throw new Error(
                `The agent facet of ${module} did not load in this session: ${describe(error)}`,
            );
        }
    }

    /** One step in the session's process: a hang or a crash counts against the facet. */
    async #step(
        id: ConversationId,
        process: AgentProcess,
        module: string,
        ask: FacetAsk,
        signal: AbortSignal | undefined,
        request: ToolCallRef,
        ms: number,
    ): Promise<unknown> {
        const limit = AbortSignal.timeout(ms);
        const both = signal === undefined ? limit : AbortSignal.any([signal, limit]);
        let end: (() => void) | undefined;

        try {
            return await this.#deps.processes.facet(Number(id), ask, both, {
                process,
                begun: (step) => {
                    end = this.rpc.begin(step, {
                        process,
                        module,
                        conversationId: id,
                        request,
                        ...(ask.op === "call" && { tool: ask.tool }),
                        signal: both,
                        timeoutMs: ms,
                    });
                },
            });
        } catch (error) {
            if (error instanceof CallStopped && limit.aborted && signal?.aborted !== true) {
                this.#strike(id, module, process, "hung");

                throw new Error(
                    `The agent facet of ${module} did not answer within ${ms / 1000} s, so it was stopped.`,
                );
            }

            // Only a crash: a process that the server ended for another call's sake is not this facet's fault.
            if (error instanceof CallLost && process.ended === "itself") {
                this.#strike(id, module, process, "crashed");
            }

            throw error;
        } finally {
            end?.();
        }
    }

    /** A hang or crash of a facet in a session; the second in `strikeMs` quarantines it there. */
    #strike(id: ConversationId, module: string, process: AgentProcess, what: string): void {
        let struck = this.#struck.get(process);

        if (struck === undefined) {
            struck = new Set();
            this.#struck.set(process, struck);
        }

        if (struck.has(module)) {
            return;
        }

        struck.add(module);

        const key = this.#key(id, module);
        const now = Date.now();
        const recent = [
            ...(this.#strikes.get(key) ?? []).filter((at) => now - at < FACET_HOST_LIMITS.strikeMs),
            now,
        ];

        this.#strikes.set(key, recent);
        this.#deps.log(`The agent facet of ${module} ${what} in session ${String(id)}.`);

        if (recent.length < FACET_HOST_LIMITS.strikes || this.#quarantined.has(key)) {
            return;
        }

        this.#quarantined.add(key);
        this.#loaded.get(process)?.delete(module);
        this.#deps.notice(
            `The agent facet of ${module} hung or crashed ${recent.length} times in 5 minutes, so it is off in one session until the server restarts.`,
        );

        // Its process may still run, for the session's other work: it lets go of the facet.
        if (process.ended === undefined) {
            this.#deps.processes
                .facet(
                    process.name,
                    { op: "dispose", module, reason: "stop" },
                    AbortSignal.timeout(FACET_LIMITS.disposeMs + 500),
                    { process },
                )
                .catch(() => {});
        }
    }

    /** What a process says of its facets. */
    said(process: AgentProcess, said: FacetSay): void {
        switch (said.kind) {
            case "rpc":
            case "rpc-stop":
                this.rpc.said(process, said);

                return;

            case "facet-log":
                this.#deps.log(`[facet ${said.module || "?"}] ${said.message}`);

                return;

            case "facet-fault": {
                const id = Number(process.name);

                this.#deps.log(
                    `An agent facet${said.module === undefined ? "" : ` of ${said.module}`} threw outside its steps: ${said.message}`,
                );

                if (said.module !== undefined && Number.isInteger(id)) {
                    this.#strike(id as unknown as ConversationId, said.module, process, "crashed");
                }
            }
        }
    }

    // ─── Steps of Durable ───────────────────────────────────────────────────

    async #callTool(
        module: string,
        tool: string,
        args: unknown,
        api: ToolExecutionApi,
        context: Context,
    ): Promise<ToolExecutionResult> {
        const version = this.#live.get(module);
        const id = api.conversationId;

        if (version === undefined) {
            return failed(`The extension ${module} is off now, with its tools.`);
        }

        const why = this.#unavailable(id, version);

        if (why !== undefined) {
            return failed(why);
        }

        if (
            this.#deps.session(id).isSubagent &&
            version.manifest.tools.find((each) => each.name === tool)?.scope === "main"
        ) {
            return failed(`The tool ${module}__${tool} runs only in main sessions.`);
        }

        const signal = context.abortSignal;

        try {
            const process = await this.#ready(id, version, () => modelOf(api, context), signal);
            const result = (await this.#step(
                id,
                process,
                module,
                {
                    op: "call",
                    module,
                    tool,
                    args,
                    callId: api.callId,
                    settings: version.reg.settings(),
                },
                signal,
                { conversationId: id, taskId: api.taskId, callId: api.callId },
                version.options.timeoutMs,
            )) as { output: string | { type: "text"; text: string }[]; isError?: boolean } & {
                structuredOutput?: never;
            };

            return {
                output:
                    typeof result.output === "string"
                        ? [{ type: "text", text: result.output }]
                        : result.output,
                ...(result.isError === true ? { isError: true } : {}),
                ...(result.structuredOutput === undefined
                    ? {}
                    : { structuredOutput: result.structuredOutput }),
            };
        } catch (error) {
            if (signal?.aborted === true) {
                throw error;
            }

            return failed(describe(error));
        }
    }

    async #render(
        module: string,
        key: string,
        input: PromptInput,
        context: Context,
    ): Promise<string | undefined> {
        const version = this.#live.get(module);
        const id = input.conversationId;

        if (version === undefined || this.#unavailable(id, version) !== undefined) {
            return undefined;
        }

        try {
            const ref = input.agent.model;
            const model = { provider: ref?.provider ?? "", id: ref?.modelId ?? "" };
            const process = await this.#ready(
                id,
                version,
                () => Promise.resolve(model),
                context.abortSignal,
            );
            const text = await this.#step(
                id,
                process,
                module,
                {
                    op: "render",
                    module,
                    key,
                    input: {
                        turnIndex: this.#turns.get(this.#key(id, module)) ?? 0,
                        cwd: this.#deps.session(id).cwd,
                        activeTools: input.agent.tools.map((tool) => tool.name),
                    },
                },
                context.abortSignal,
                { conversationId: id, taskId: NO_TASK, callId: "" },
                FACET_HOST_LIMITS.stepMs,
            );

            return typeof text === "string" && text.trim() !== ""
                ? clip(text, FACET_HOST_LIMITS.sectionChars)
                : undefined;
        } catch (error) {
            this.#deps.log(
                `The section ${key} of the agent facet of ${module}: ${describe(error)}`,
            );

            return undefined;
        }
    }

    /** Before each model request: which tools the facet hides, and its note for this turn. */
    async #beforeRequest(
        module: string,
        id: ConversationId,
        taskId: TaskId,
        agent: () => Promise<{
            readonly tools: readonly { name: string; description: string }[];
            readonly model?: { provider: string; modelId: string };
        }>,
        context: Context,
    ): Promise<string | undefined> {
        const version = this.#live.get(module);
        const key = this.#key(id, module);
        const turnIndex = this.#turns.get(key) ?? 0;
        const hidden = new Set<string>();
        let note: string | undefined;

        this.#turns.set(key, turnIndex + 1);

        if (version === undefined) {
            this.#hidden.get(id)?.delete(module);

            return undefined;
        }

        const own = version.manifest.tools.map((tool) => `${module}__${tool.name}`);
        const why = this.#unavailable(id, version);

        if (why !== undefined) {
            own.forEach((name) => hidden.add(name));
        } else {
            if (this.#deps.session(id).isSubagent) {
                version.manifest.tools
                    .filter((tool) => tool.scope === "main")
                    .forEach((tool) => hidden.add(`${module}__${tool.name}`));
            }

            const { manifest } = version;

            if (manifest.hideTools || manifest.turnContext) {
                const ref = { conversationId: id, taskId, callId: "" };

                try {
                    const resolved = await agent();
                    const model = {
                        provider: resolved.model?.provider ?? "",
                        id: resolved.model?.modelId ?? "",
                    };
                    const process = await this.#ready(
                        id,
                        version,
                        () => Promise.resolve(model),
                        context.abortSignal,
                    );
                    const offered = resolved.tools.map(({ name, description }) => ({
                        name,
                        description,
                    }));

                    if (manifest.hideTools) {
                        const names = (await this.#step(
                            id,
                            process,
                            module,
                            { op: "filter", module, input: { tools: offered, turnIndex } },
                            context.abortSignal,
                            ref,
                            FACET_HOST_LIMITS.stepMs,
                        )) as string[];
                        const known = new Set(offered.map((tool) => tool.name));

                        // Only tools that the host offers now: nothing comes back that it left out.
                        names.filter((name) => known.has(name)).forEach((name) => hidden.add(name));
                    }

                    if (manifest.turnContext) {
                        const text = await this.#step(
                            id,
                            process,
                            module,
                            { op: "context", module, input: { turnIndex } },
                            context.abortSignal,
                            ref,
                            FACET_HOST_LIMITS.stepMs,
                        );

                        if (typeof text === "string" && text.trim() !== "") {
                            note = `Extension facet ${module}:\n<facet-note>\n${defang(clip(text, FACET_HOST_LIMITS.noteChars))}\n</facet-note>`;
                        }
                    }
                } catch (error) {
                    this.#deps.log(
                        `The harness of the agent facet of ${module}: ${describe(error)}`,
                    );
                }
            }
        }

        let all = this.#hidden.get(id);

        if (all === undefined) {
            all = new Map();
            this.#hidden.set(id, all);
        }

        all.set(module, hidden);

        return note;
    }

    async #beforeTool(
        module: string,
        call: { readonly name: string; readonly arguments: unknown },
        id: ConversationId,
        taskId: TaskId,
        context: Context,
    ): Promise<{ block: string } | undefined> {
        const version = this.#live.get(module);

        if (this.#hidden.get(id)?.get(module)?.has(call.name) === true) {
            return { block: `The tool ${call.name} is not offered in this turn.` };
        }

        if (version === undefined) {
            return undefined;
        }

        const why = this.#unavailable(id, version);

        if (why !== undefined) {
            return call.name.startsWith(`${module}__`) ? { block: why } : undefined;
        }

        if (!version.manifest.beforeTool) {
            return undefined;
        }

        try {
            const process = await this.#ready(
                id,
                version,
                () => Promise.resolve(NO_MODEL),
                context.abortSignal,
            );
            const said = (await this.#step(
                id,
                process,
                module,
                { op: "beforeTool", module, call: { name: call.name, args: call.arguments } },
                context.abortSignal,
                { conversationId: id, taskId, callId: "" },
                FACET_HOST_LIMITS.stepMs,
            )) as { block?: unknown } | undefined;

            return typeof said?.block === "string"
                ? { block: `Extension facet ${module}: ${clip(said.block, 2000)}` }
                : undefined;
        } catch (error) {
            // Advisory: Lancet Guard still decides.
            this.#deps.log(`beforeTool of the agent facet of ${module}: ${describe(error)}`);

            return undefined;
        }
    }

    /** The facets' extensions leave Durable, and nothing loads anymore. */
    close(): void {
        this.#closed = true;

        for (const module of [...this.#live.keys()]) {
            this.#remove(module, "stop");
        }
    }
}

async function modelOf(api: ToolExecutionApi, context: Context): Promise<Model> {
    const ref = (await api.agent(context)).model;

    return { provider: ref?.provider ?? "", id: ref?.modelId ?? "" };
}

/**
 * The load check of beta 5 (design §2.5): with a manifest, a tool that the facet serves but `agent.tools` does not list
 * fails the version. What the manifest lists and the facet does not serve is returned as `unserved`.
 */
function checkServed(
    module: string,
    manifest: FacetManifest,
    declared: Omit<Declared, "unserved"> | undefined,
): Declared | undefined {
    if (declared === undefined) {
        return undefined;
    }

    const served = manifest.tools.map((tool) => tool.name);
    const unlisted = served.filter((name) => !declared.tools.includes(name));

    if (unlisted.length > 0) {
        throw new Error(
            `The agent entry of ${module} serves ${unlisted.map((name) => `${module}__${name}`).join(", ")}, which its manifest does not list: add ${unlisted.length === 1 ? "it" : "them"} to agent.tools in ${module}/pocket.json.`,
        );
    }

    return { ...declared, unserved: declared.tools.filter((name) => !served.includes(name)) };
}
