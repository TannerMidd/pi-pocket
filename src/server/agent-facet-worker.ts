/**
 * Agent facets in the process of one agent (`agent-worker.ts`): each module's facet as generations. A new generation
 * loads beside the one that runs; a failed load leaves that one in place. A step starts on the active generation and
 * ends on it, so a tool call that began before a reload finishes on the old code, which then goes (`dispose("reload")`).
 *
 * Facet code is the owner's trusted code. This process contains its faults, hangs, and memory: it is not a sandbox.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { registerHooks } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { FacetAsk, FacetSession, FacetTarget, Say, Sent } from "./agent-frames.ts";
import type {
    AgentFacet,
    AgentFacetContext,
    AgentFacetSection,
    AgentFacetTool,
    AgentFacetToolResult,
} from "./api/agent-facet.ts";

export const FACET_LIMITS = {
    /** The default export must give its facet within this long. */
    setupMs: 5000,
    /** `dispose` of a generation that goes may take this long. */
    disposeMs: 2000,
    tools: 64,
    sections: 16,
    descriptionChars: 4096,
    schemaChars: 64 * 1024,
    logChars: 2000,
};

/** What the host learns of a generation: what it registers in Pi Durable for it. */
export type FacetManifest = {
    tools: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
        structuredOutputSchema?: Record<string, unknown>;
        replay: "safe" | "unsafe";
        scope: "main" | "all";
    }[];
    sections: string[];
    hideTools: boolean;
    turnContext: boolean;
    beforeTool: boolean;
};

type Generation = {
    readonly generation: number;
    readonly facet: AgentFacet;
    readonly tools: ReadonlyMap<string, AgentFacetTool>;
    readonly sections: ReadonlyMap<string, AgentFacetSection>;
    readonly manifest: FacetManifest;
    inFlight: number;
};

type ModuleState = {
    active: Generation | undefined;
    readonly draining: Set<Generation>;
    settings: Record<string, unknown>;
    /** A load that runs now: one at a time. */
    loading: Promise<unknown> | undefined;
};

const TOOL_NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
const SECTION_KEY = /^[a-z][a-z0-9_-]{0,31}$/;

function fail(message: string): never {
    throw new Error(message);
}

/** A copy of a JSON value, or why it is not one. */
function json(value: unknown, what: string, max = FACET_LIMITS.schemaChars): unknown {
    let text: string | undefined;

    try {
        text = JSON.stringify(value);
    } catch {
        text = undefined;
    }

    if (text === undefined) {
        fail(`${what} must be JSON`);
    }

    if (text!.length > max) {
        fail(`${what} has more than ${max} characters`);
    }

    return JSON.parse(text!) as unknown;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** The facet that a default export gave, checked, and what the host registers of it. */
function checked(facet: unknown, generation: number): Generation {
    if (!isObject(facet)) {
        fail("the default export must give an object: { tools, harness, dispose }");
    }

    const given = facet as AgentFacet;
    const tools = new Map<string, AgentFacetTool>();
    const manifest: FacetManifest = {
        tools: [],
        sections: [],
        hideTools: false,
        turnContext: false,
        beforeTool: false,
    };

    if (given.tools !== undefined && !Array.isArray(given.tools)) {
        fail("tools must be an array");
    }

    if ((given.tools?.length ?? 0) > FACET_LIMITS.tools) {
        fail(`a facet has at most ${FACET_LIMITS.tools} tools`);
    }

    for (const tool of given.tools ?? []) {
        const name = isObject(tool) ? tool.name : undefined;

        if (typeof name !== "string" || !TOOL_NAME.test(name)) {
            fail(
                `the tool name ${JSON.stringify(name)} must be 1 to 48 letters, digits, _ or -, first a letter`,
            );
        }

        if (tools.has(name)) {
            fail(`two tools are named ${name}`);
        }

        if (
            typeof tool.description !== "string" ||
            tool.description.trim() === "" ||
            tool.description.length > FACET_LIMITS.descriptionChars
        ) {
            fail(
                `the tool ${name} needs a description of 1 to ${FACET_LIMITS.descriptionChars} characters`,
            );
        }

        if (!isObject(tool.parameters)) {
            fail(`the parameters of the tool ${name} must be a JSON Schema object`);
        }

        if (typeof tool.execute !== "function") {
            fail(`the tool ${name} has no execute function`);
        }

        if (tool.replay !== undefined && tool.replay !== "safe" && tool.replay !== "unsafe") {
            fail(`replay of the tool ${name} must be "safe" or "unsafe"`);
        }

        if (tool.scope !== undefined && tool.scope !== "main" && tool.scope !== "all") {
            fail(`scope of the tool ${name} must be "main" or "all"`);
        }

        if (tool.structuredOutputSchema !== undefined && !isObject(tool.structuredOutputSchema)) {
            fail(`structuredOutputSchema of the tool ${name} must be a JSON Schema object`);
        }

        tools.set(name, tool);
        manifest.tools.push({
            name,
            description: tool.description,
            parameters: json(tool.parameters, `the parameters of ${name}`) as Record<
                string,
                unknown
            >,
            ...(tool.structuredOutputSchema === undefined
                ? {}
                : {
                      structuredOutputSchema: json(
                          tool.structuredOutputSchema,
                          `structuredOutputSchema of ${name}`,
                      ) as Record<string, unknown>,
                  }),
            replay: tool.replay ?? "unsafe",
            scope: tool.scope ?? "all",
        });
    }

    const harness = given.harness;
    const sections = new Map<string, AgentFacetSection>();

    if (harness !== undefined) {
        if (!isObject(harness)) {
            fail("harness must be an object");
        }

        if (harness.sections !== undefined && !Array.isArray(harness.sections)) {
            fail("harness.sections must be an array");
        }

        if ((harness.sections?.length ?? 0) > FACET_LIMITS.sections) {
            fail(`a facet has at most ${FACET_LIMITS.sections} sections`);
        }

        for (const section of harness.sections ?? []) {
            const key = isObject(section) ? section.key : undefined;

            if (typeof key !== "string" || !SECTION_KEY.test(key)) {
                fail(
                    `the section key ${JSON.stringify(key)} must be 1 to 32 small letters, digits, _ or -, first a letter`,
                );
            }

            if (sections.has(key) || typeof section.render !== "function") {
                fail(`the section ${key} is there twice, or has no render function`);
            }

            sections.set(key, section);
            manifest.sections.push(key);
        }

        for (const hook of ["hideTools", "turnContext", "beforeTool"] as const) {
            if (harness[hook] !== undefined && typeof harness[hook] !== "function") {
                fail(`harness.${hook} must be a function`);
            }

            manifest[hook] = typeof harness[hook] === "function";
        }
    }

    if (given.dispose !== undefined && typeof given.dispose !== "function") {
        fail("dispose must be a function");
    }

    return { generation, facet: given, tools, sections, manifest, inFlight: 0 };
}

/** What a tool gave, as the host takes it. */
function toolResult(result: unknown, tool: string): AgentFacetToolResult {
    if (!isObject(result)) {
        fail(`the tool ${tool} gave no result object: { output }`);
    }

    const { output, isError, structuredOutput } = result as Partial<AgentFacetToolResult>;
    const text =
        typeof output === "string"
            ? output
            : Array.isArray(output) &&
                output.every(
                    (part) =>
                        isObject(part) && part.type === "text" && typeof part.text === "string",
                )
              ? output.map((part) => ({ type: "text" as const, text: part.text }))
              : fail(`the output of the tool ${tool} must be text, or a list of text parts`);

    return {
        output: text,
        ...(isError === true ? { isError: true } : {}),
        ...(structuredOutput === undefined
            ? {}
            : {
                  structuredOutput: json(
                      structuredOutput,
                      `the structured output of ${tool}`,
                      4 * 1024 * 1024,
                  ),
              }),
    };
}

/** `promise`, or an error after `ms`: what a facet does not give in time no longer counts. */
async function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;

    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(
                    () => reject(new Error(`${what} took more than ${ms / 1000} s`)),
                    ms,
                );
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** Pi Pocket's own package: a facet's copy has no `node_modules` above it, so its packages come from here. */
const APP = new URL("../../package.json", import.meta.url).href;
const NOT_FOUND = new Set(["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"]);
let resolving = false;

/** A package that a facet imports and that its folder does not have comes from Pi Pocket's (as for drop-ins). */
function resolvePackages(): void {
    if (resolving) {
        return;
    }

    resolving = true;
    registerHooks({
        resolve(specifier, context, next) {
            try {
                return next(specifier, context);
            } catch (error) {
                if (
                    /^(\.{0,2}\/|[a-zA-Z][a-zA-Z\d+.-]*:|#|\\)/.test(specifier) ||
                    !NOT_FOUND.has((error as NodeJS.ErrnoException).code ?? "")
                ) {
                    throw error;
                }

                return next(specifier, { ...context, parentURL: APP });
            }
        },
    });
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class FacetRuntime {
    readonly #say: (said: Say) => void;
    readonly #envIn: (cwd: string) => ExecutionEnv;
    readonly #end: () => void;
    readonly #modules = new Map<string, ModuleState>();
    /** The step that runs now, for the calls that a facet makes of the server. */
    readonly #steps = new AsyncLocalStorage<{ ask: number; module: string; op: FacetAsk["op"] }>();
    readonly #rpcs = new Map<number, (sent: Sent) => void>();
    /** The folder of each loaded revision, by module: a fault's stack names its facet. */
    readonly #folders = new Map<string, string>();
    #rpcIds = 0;
    #watching = false;

    constructor(say: (said: Say) => void, envIn: (cwd: string) => ExecutionEnv, end: () => void) {
        this.#say = say;
        this.#envIn = envIn;
        this.#end = end;
    }

    /** One step: its value for `done`. */
    async run(id: number, ask: FacetAsk, signal: AbortSignal): Promise<unknown> {
        if (ask.op === "load") {
            return this.#load(id, ask);
        }

        if (ask.op === "dispose") {
            await this.#dispose(ask.module, ask.reason);

            return undefined;
        }

        const state = this.#modules.get(ask.module);
        const active = state?.active;

        if (state === undefined || active === undefined) {
            throw new Error(`The agent facet of ${ask.module} is not loaded in this process.`);
        }

        // The step stays on the generation it started on, also when a new one loads meanwhile.
        active.inFlight++;

        try {
            return await this.#steps.run({ ask: id, module: ask.module, op: ask.op }, () =>
                this.#step(state, active, ask, signal),
            );
        } finally {
            active.inFlight--;
            this.#drained(state, active);
        }
    }

    async #step(
        state: ModuleState,
        active: Generation,
        ask: Exclude<FacetAsk, { op: "load" | "dispose" }>,
        signal: AbortSignal,
    ): Promise<unknown> {
        const { harness } = active.facet;

        switch (ask.op) {
            case "call": {
                state.settings = ask.settings;
                const tool = active.tools.get(ask.tool);

                if (tool === undefined) {
                    return {
                        output: `The tool ${ask.tool} of ${ask.module} changed while this call waited, and is not there anymore. Use the tools that you have now.`,
                        isError: true,
                    } satisfies AgentFacetToolResult;
                }

                return toolResult(
                    await tool.execute(
                        isObject(ask.args) ? ask.args : {},
                        Object.freeze({ callId: ask.callId, signal }),
                    ),
                    ask.tool,
                );
            }

            case "render": {
                const text = await active.sections
                    .get(ask.key)
                    ?.render(ask.input as Parameters<AgentFacetSection["render"]>[0]);

                return typeof text === "string" ? text : undefined;
            }

            case "filter": {
                const names = await harness?.hideTools?.(
                    ask.input as Parameters<NonNullable<typeof harness.hideTools>>[0],
                );

                return Array.isArray(names)
                    ? names.filter((name): name is string => typeof name === "string")
                    : [];
            }

            case "context": {
                const text = await harness?.turnContext?.(
                    ask.input as Parameters<NonNullable<typeof harness.turnContext>>[0],
                );

                return typeof text === "string" ? text : undefined;
            }

            case "beforeTool": {
                const said = await harness?.beforeTool?.(ask.call);

                // Only a block: a facet never rewrites a call.
                return isObject(said) && typeof said.block === "string"
                    ? { block: said.block }
                    : undefined;
            }
        }
    }

    async #load(id: number, ask: Extract<FacetAsk, { op: "load" }>): Promise<FacetManifest> {
        this.#watch();
        resolvePackages();

        const state: ModuleState = this.#modules.get(ask.module) ?? {
            active: undefined,
            draining: new Set(),
            settings: {},
            loading: undefined,
        };

        this.#modules.set(ask.module, state);

        while (state.loading !== undefined) {
            await state.loading.catch(() => {});
        }

        if (state.active !== undefined && state.active.generation >= ask.generation) {
            if (state.active.generation === ask.generation) {
                return state.active.manifest;
            }

            throw new Error(`A newer version of the agent facet of ${ask.module} runs here.`);
        }

        const loading = (async () => {
            this.#folders.set(dirname(ask.entry), ask.module);

            const url = `${pathToFileURL(ask.entry).href}?generation=${ask.generation}`;
            const loaded = (await import(url)) as { default?: unknown };

            if (typeof loaded.default !== "function") {
                fail("the facet has no default export function");
            }

            state.settings = ask.settings;

            const context = this.#context(
                ask.module,
                ask.revision,
                ask.session,
                state,
                ask.data === true,
            );
            const facet = await this.#steps.run({ ask: id, module: ask.module, op: "load" }, () =>
                within(
                    Promise.resolve((loaded.default as (context: unknown) => unknown)(context)),
                    FACET_LIMITS.setupMs,
                    "The facet's default export",
                ),
            );

            return checked(facet, ask.generation);
        })();

        state.loading = loading;

        let next: Generation;

        try {
            next = await loading;
        } finally {
            state.loading = undefined;
        }

        const before = state.active;

        state.active = next;

        if (before !== undefined) {
            state.draining.add(before);
            this.#drained(state, before);
        }

        return next.manifest;
    }

    /** A generation that no step uses anymore goes, once a newer one is active. */
    #drained(state: ModuleState, generation: Generation): void {
        if (generation.inFlight === 0 && state.draining.delete(generation)) {
            void this.#disposeOne(generation, "reload");
        }
    }

    async #disposeOne(
        generation: Generation,
        reason: Parameters<NonNullable<AgentFacet["dispose"]>>[0],
    ): Promise<void> {
        try {
            await within(
                Promise.resolve(generation.facet.dispose?.(reason)),
                FACET_LIMITS.disposeMs,
                "dispose",
            );
        } catch (error) {
            this.#say({
                kind: "facet-log",
                module: "",
                message: `dispose of a facet failed: ${message(error)}`,
            });
        }
    }

    async #dispose(module: string, reason: Parameters<NonNullable<AgentFacet["dispose"]>>[0]) {
        const state = this.#modules.get(module);

        if (state === undefined) {
            return;
        }

        this.#modules.delete(module);

        await Promise.all(
            [state.active, ...state.draining].flatMap((each) =>
                each === undefined ? [] : this.#disposeOne(each, reason),
            ),
        );
    }

    #context(
        module: string,
        revision: string,
        session: FacetSession,
        state: ModuleState,
        data: boolean,
    ): AgentFacetContext {
        const call = (target: FacetTarget, payload?: unknown, signal?: AbortSignal) =>
            this.#rpc(module, target, payload, signal);
        // `ctx.use(service)`: each method of the service as an async call. Not a thenable, so it can be awaited.
        const use = (service: string) =>
            new Proxy(Object.freeze({}), {
                get: (_target, method) =>
                    typeof method !== "string" || method === "then"
                        ? undefined
                        : (payload?: unknown, signal?: AbortSignal) =>
                              call(
                                  { kind: "service", service: String(service), method },
                                  payload,
                                  signal,
                              ),
            });
        // `ctx.data`, only with `agent.reads`: declared reads, in the facet's own tool calls (`data-web.ts`).
        const tables = Object.freeze({
            table: (name: string) => {
                const table = String(name);

                return Object.freeze({
                    get: (key: unknown, signal?: AbortSignal) =>
                        call({ kind: "data", op: "get", table }, { key }, signal),
                    query: (query?: unknown, signal?: AbortSignal) =>
                        call({ kind: "data", op: "query", table }, { query }, signal),
                });
            },
        });

        return Object.freeze({
            module,
            revision,
            session: Object.freeze({ ...session, model: Object.freeze({ ...session.model }) }),
            settings: () => Object.freeze({ ...state.settings }) as never,
            serverCall: <T>(method: string, payload?: unknown, signal?: AbortSignal) =>
                call({ kind: "server", method: String(method) }, payload, signal) as Promise<T>,
            serviceCall: <T>(
                service: string,
                method: string,
                payload?: unknown,
                signal?: AbortSignal,
            ) =>
                call(
                    { kind: "service", service: String(service), method: String(method) },
                    payload,
                    signal,
                ) as Promise<T>,
            knots: Object.freeze({
                query: (...args: unknown[]) => call({ kind: "knots", op: "query" }, args),
                get: (...args: unknown[]) => call({ kind: "knots", op: "get" }, args),
                invoke: (...args: unknown[]) => call({ kind: "knots", op: "invoke" }, args),
            }) as never,
            use: use as never,
            ...(data ? { data: tables as never } : {}),
            env: this.#envIn(session.cwd),
            log: (text: string) =>
                this.#say({
                    kind: "facet-log",
                    module,
                    message: String(text).slice(0, FACET_LIMITS.logChars),
                }),
        });
    }

    #rpc(
        module: string,
        target: FacetTarget,
        payload: unknown,
        signal: AbortSignal | undefined,
    ): Promise<unknown> {
        const step = this.#steps.getStore();

        if (step?.module !== module) {
            return Promise.reject(
                new Error(
                    "A facet calls the server only while the host waits for one of its steps: a tool call, a section, or a hook.",
                ),
            );
        }

        // The host refuses it too: a section, a hook or a load has no tool call to read for.
        if (target.kind === "data" && step.op !== "call") {
            return Promise.reject(
                new Error(
                    "ctx.data reads only in one of the facet's own tool calls: sections and hooks use ctx.serverCall.",
                ),
            );
        }

        if (signal?.aborted === true) {
            return Promise.reject(new Error("Operation aborted"));
        }

        const id = ++this.#rpcIds;

        return new Promise((resolve, reject) => {
            const stop = () => {
                if (this.#rpcs.delete(id)) {
                    this.#say({ kind: "rpc-stop", id });
                    reject(new Error("Operation aborted"));
                }
            };

            signal?.addEventListener("abort", stop, { once: true });
            this.#rpcs.set(id, (sent) => {
                signal?.removeEventListener("abort", stop);

                if (sent.ok) {
                    resolve(sent.value);
                } else {
                    reject(new Error(sent.error.message));
                }
            });

            try {
                this.#say({ kind: "rpc", id, ask: step.ask, module, target, payload });
            } catch (error) {
                // A value that does not cross, such as a function.
                this.#rpcs.delete(id);
                reject(new Error(`The payload cannot be sent: ${message(error)}`));
            }
        });
    }

    rpcDone(id: number, result: Sent): void {
        const settle = this.#rpcs.get(id);

        this.#rpcs.delete(id);
        settle?.(result);
    }

    /** The facet whose code a stack runs in, if any. */
    moduleOf(stack: string | undefined): string | undefined {
        for (const line of stack?.split("\n") ?? []) {
            for (const [folder, module] of this.#folders) {
                if (line.includes(folder) || line.includes(pathToFileURL(folder).href)) {
                    return module;
                }
            }
        }

        return undefined;
    }

    /** From the first facet on: code of a facet that throws where no step waits ends this process, and says whose. */
    #watch(): void {
        if (this.#watching) {
            return;
        }

        this.#watching = true;

        const fault = (error: unknown) => {
            try {
                this.#say({
                    kind: "facet-fault",
                    module: this.moduleOf(error instanceof Error ? error.stack : undefined),
                    message: message(error).slice(0, FACET_LIMITS.logChars),
                });
            } finally {
                this.#end();
            }
        };

        process.on("uncaughtException", fault);
        process.on("unhandledRejection", fault);
    }
}
