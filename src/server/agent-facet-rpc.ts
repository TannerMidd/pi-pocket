/**
 * What an agent facet asks of the server (`ctx.serverCall`, `ctx.serviceCall`): checked here before any handler runs.
 * A call counts only while one of the facet's own steps runs in that session's process (a tool call, a section, a hook),
 * for that module, and not stopped. The agent acts with the lowest role among the person who asked for the turn and
 * everyone else who can see the session, and that person must still be allowed to steer it. What comes back is JSON,
 * with the session's hidden values replaced.
 */
import { serialize } from "node:v8";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ToolCallRef } from "../../types/pocket.d.ts";
import type { AgentProcess, FacetSay } from "./agent-process.ts";
import type { AgentRpcHandler } from "./api/agent-facet.ts";
import type { KnotsApi } from "./api/knots.ts";
import type { Role } from "./config.ts";
import type { AgentDataRead, DataService } from "./data-web.ts";
import { describe, HttpError } from "./errors.ts";

export const RPC_LIMITS = {
    /** Bytes of a payload, and of an answer. */
    bytes: 4 * 1024 * 1024,
    /** Calls that run at once, in one process. */
    running: 32,
};

const RANK: Readonly<Record<Role, number>> = { viewer: 0, guest: 1, owner: 2 };

/** Who is in a session, as the host sees it now. */
export interface FacetPeople {
    /** The person who asked for the session's current turn, while they may still steer it. */
    requester(id: ConversationId): { readonly id: string; readonly role: Role } | undefined;
    /** Everyone who can see the session now, the requester too. */
    audience(id: ConversationId): readonly { readonly id: string; readonly role: Role }[];
}

/**
 * Everyone who can see session `id` now, the requester too: the audience of the lowest-role rule (design §3). The 1
 * place of this rule, for agent entries (`agent-facet-web.ts`) and for the role that a tab shows (`room.ts`).
 */
export function sessionAudience<U extends { readonly id: string; readonly role: Role }>(
    app: {
        readonly config: { readonly users: readonly U[] };
        canSee(user: U, id: ConversationId): boolean;
    },
    id: ConversationId,
): { id: string; role: Role }[] {
    return app.config.users
        .filter((user) => app.canSee(user, id))
        .map((user) => ({ id: user.id, role: user.role }));
}

/**
 * The role the agent acts with in session `id`: the lowest of the requester's and every person's who can see it. Undefined
 * when nobody may steer it now.
 */
export function agentRole(
    people: FacetPeople,
    id: ConversationId,
): { requesterId: string; role: Role } | undefined {
    const requester = people.requester(id);

    if (requester === undefined) {
        return undefined;
    }

    let role = requester.role;

    for (const person of people.audience(id)) {
        if (RANK[person.role] < RANK[role]) {
            role = person.role;
        }
    }

    return { requesterId: requester.id, role };
}

/** One step of a facet that the host waits for now: what its calls of the server act for. */
export interface FacetStep {
    readonly process: AgentProcess;
    readonly module: string;
    readonly conversationId: ConversationId;
    /** The tool call, or the turn's task with no call id for a section or hook. */
    readonly request: ToolCallRef;
    /** The facet's tool that runs, by its own name (without `<module>__`); none for a load, a section or a hook. */
    readonly tool?: string;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
}

export interface FacetRpcDeps {
    readonly people: FacetPeople;
    /** The `web.agentRpc` handlers of the version of `module` that runs now. */
    handlers(module: string): Readonly<Record<string, AgentRpcHandler>> | undefined;
    /** The services that the facet of `module` may call (`AgentFacetOptions.services`). */
    services(module: string): readonly string[];
    /** What a module or `cap:` name offers now (`web.provide`). */
    service(name: string): unknown;
    /** `host.knots`, or undefined while knots are off. */
    knots(): KnotsApi | undefined;
    /** The app's data engine (`app.data`): `ctx.data` reads through its `agentRead`. */
    data?(): DataService | undefined;
    /** `text` without the session's hidden values (`host.redactHidden`), as JSON. */
    redact(text: string, id: ConversationId): string;
}

type Rpc = Extract<FacetSay, { kind: "rpc" }>;

const refuse = (status: number, message: string) => new HttpError(status, message);

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** The size of a value as it crosses, or more than the limit when it cannot. */
function bytes(value: unknown): number {
    try {
        return serialize(value).length;
    } catch {
        return Infinity;
    }
}

export class FacetRpc {
    readonly #deps: FacetRpcDeps;
    readonly #steps = new Map<number, FacetStep>();
    /** The calls that run, by process: each one's way to stop. */
    readonly #running = new WeakMap<AgentProcess, Map<number, AbortController>>();

    constructor(deps: FacetRpcDeps) {
        this.#deps = deps;
    }

    /** The step `ask` runs now: calls that name it count until the returned function ends it. */
    begin(ask: number, step: FacetStep): () => void {
        this.#steps.set(ask, step);

        return () => {
            this.#steps.delete(ask);
        };
    }

    /** What a process says of its facets' calls. */
    said(process: AgentProcess, said: Extract<FacetSay, { kind: "rpc" | "rpc-stop" }>): void {
        if (said.kind === "rpc-stop") {
            this.#running.get(process)?.get(said.id)?.abort(new Error("Operation aborted"));

            return;
        }

        void this.#answer(process, said);
    }

    async #answer(process: AgentProcess, said: Rpc): Promise<void> {
        let running = this.#running.get(process);

        if (running === undefined) {
            running = new Map();
            this.#running.set(process, running);
        }

        const stop = new AbortController();
        const full = running.size >= RPC_LIMITS.running;
        // Taken now: the step can end before a handler's error comes back, and that error still needs its session.
        const step = this.#steps.get(said.ask);

        running.set(said.id, stop);

        try {
            if (full) {
                throw refuse(
                    429,
                    `A facet runs at most ${RPC_LIMITS.running} server calls at once.`,
                );
            }

            const value = await this.#run(process, said, stop.signal);

            process.answerRpc(said.id, { ok: true, value });
        } catch (error) {
            // A handler's error can quote what it read: it crosses with the session's hidden values replaced too.
            process.answerRpc(said.id, {
                ok: false,
                error: {
                    type: "other",
                    message: this.#hidden(
                        process,
                        step,
                        error instanceof Error ? error.message : describe(error),
                    ),
                },
            });
        } finally {
            running.delete(said.id);
        }
    }

    /**
     * `message` without the hidden values of the session of `step`, the step the call named. A call that names no step of
     * this process gets a refusal of the host, which quotes nothing; a message that does not survive the replacement is
     * left out.
     */
    #hidden(process: AgentProcess, step: FacetStep | undefined, message: string): string {
        if (step === undefined || step.process !== process) {
            return message;
        }

        try {
            const text = JSON.parse(
                this.#deps.redact(JSON.stringify(message), step.conversationId),
            );

            return typeof text === "string" ? text : "The call failed.";
        } catch {
            return "The call failed.";
        }
    }

    /** Throws unless step `ask` still runs as `step`, the call is not stopped, and `requesterId` may still steer. */
    #live(ask: number, step: FacetStep, stopped: AbortSignal, requesterId: string): void {
        if (this.#steps.get(ask) !== step || step.signal.aborted || stopped.aborted) {
            throw refuse(403, "The tool call ended, so ctx.data does not read for it.");
        }

        if (agentRole(this.#deps.people, step.conversationId)?.requesterId !== requesterId) {
            throw refuse(403, "The person who asked may no longer steer this session.");
        }
    }

    async #run(process: AgentProcess, said: Rpc, stopped: AbortSignal): Promise<unknown> {
        const step = this.#steps.get(said.ask);

        if (
            step === undefined ||
            step.process !== process ||
            step.module !== said.module ||
            step.signal.aborted
        ) {
            throw refuse(
                403,
                "A facet calls the server only while one of its own steps runs: a tool call, a section, or a hook.",
            );
        }

        if (bytes(said.payload) > RPC_LIMITS.bytes) {
            throw refuse(413, `A payload has at most ${RPC_LIMITS.bytes / 1024 / 1024} MB.`);
        }

        const agent = agentRole(this.#deps.people, step.conversationId);

        if (agent === undefined) {
            throw refuse(403, "Nobody who may steer this session asked for this turn.");
        }

        const signal = AbortSignal.any([step.signal, stopped, AbortSignal.timeout(step.timeoutMs)]);
        const { target, payload } = said;
        let work: () => unknown;

        switch (target.kind) {
            case "server": {
                const handlers = this.#deps.handlers(step.module);
                const handler =
                    handlers !== undefined && Object.hasOwn(handlers, target.method)
                        ? handlers[target.method]
                        : undefined;

                if (typeof handler !== "function") {
                    throw refuse(404, `${step.module} has no agentRpc handler ${target.method}.`);
                }

                const ctx = Object.freeze({
                    conversationId: step.conversationId,
                    requesterId: agent.requesterId,
                    requesterRole: agent.role,
                    request: step.request,
                    signal,
                });

                work = () => handler(payload, ctx);
                break;
            }

            case "service": {
                // `agent.uses` can name a version (`name@2`): the call names the service.
                if (
                    !this.#deps
                        .services(step.module)
                        .some((each) => each.replace(/@\d+$/, "") === target.service)
                ) {
                    throw refuse(
                        403,
                        `The facet of ${step.module} may not call ${target.service}: add it to agent.uses in its manifest, or to the services of web.agentFacet.`,
                    );
                }

                const service = this.#deps.service(target.service) as
                    Record<string, unknown> | undefined;
                const method =
                    typeof service === "object" &&
                    service !== null &&
                    Object.hasOwn(service, target.method)
                        ? service[target.method]
                        : undefined;

                if (typeof method !== "function") {
                    throw refuse(404, `${target.service} offers no ${target.method} now.`);
                }

                work = () => (method as (payload: unknown) => unknown).call(service, payload);
                break;
            }

            case "knots": {
                const knots = this.#deps.knots();
                const request = step.request;
                const args = Array.isArray(payload) ? (payload as unknown[]) : undefined;

                if (knots === undefined) {
                    throw refuse(404, "Knots are off on this server.");
                }

                // The knots check the agent of a running tool call: the lowest role of its requester and viewers.
                if (request.callId === "") {
                    throw refuse(
                        403,
                        "A facet uses knots only in one of its own tool calls, not in a section or a hook.",
                    );
                }

                if (args === undefined || args.length > 4) {
                    throw refuse(
                        400,
                        "Give ctx.knots the arguments of KnotsApi, without the caller.",
                    );
                }

                const [a, b, c, d] = args as [never, never, never, never];

                if (target.op === "query") {
                    work = () => knots.query(request, a);
                } else if (target.op === "get") {
                    work = () => knots.get(request, a, b);
                } else if (target.op === "invoke") {
                    work = () => knots.invoke(request, a, b, c, d);
                } else {
                    throw refuse(400, "A facet may query, get, or invoke knots.");
                }

                break;
            }

            case "data": {
                const data = this.#deps.data?.();
                const request = step.request;
                const given = (isRecord(payload) ? payload : {}) as {
                    key?: unknown;
                    query?: unknown;
                };

                // Only a tool call has a caller that a read can be checked against (contract 1).
                if (request.callId === "" || step.tool === undefined) {
                    throw refuse(
                        403,
                        "ctx.data reads only in one of the facet's own tool calls: sections and hooks use ctx.serverCall.",
                    );
                }

                if (data === undefined) {
                    throw refuse(404, "web.data is off on this server.");
                }

                if (target.op !== "get" && target.op !== "query") {
                    throw refuse(400, "ctx.data can get a row or query a table.");
                }

                if (target.op === "query" && given.query !== undefined && !isRecord(given.query)) {
                    throw refuse(400, "A query of ctx.data is an object.");
                }

                const read: AgentDataRead = {
                    module: step.module,
                    request,
                    tool: step.tool,
                    table: String(target.table),
                    op:
                        target.op === "get"
                            ? { kind: "get", key: given.key as string }
                            : { kind: "query", query: given.query as never },
                    // Before the read and again before the answer: the step and this call still run, and the person
                    // who asked may still steer, as at the start.
                    live: () => this.#live(said.ask, step, stopped, agent.requesterId),
                };

                work = () => data.agentRead(read);
                break;
            }

            default:
                throw refuse(400, "A facet calls the server, a service, knots, or ctx.data.");
        }

        const value = await new Promise<unknown>((resolve, reject) => {
            const abort = () =>
                reject(
                    signal.reason instanceof Error ? signal.reason : new Error("Operation aborted"),
                );

            if (signal.aborted) {
                abort();

                return;
            }

            signal.addEventListener("abort", abort, { once: true });
            Promise.resolve()
                .then(work)
                .then(resolve, reject)
                .finally(() => signal.removeEventListener("abort", abort));
        });

        if (value === undefined) {
            return undefined;
        }

        let text: string | undefined;

        try {
            text = JSON.stringify(value);
        } catch {
            text = undefined;
        }

        if (text === undefined) {
            throw refuse(500, `The answer of ${step.module} is not JSON.`);
        }

        if (text.length > RPC_LIMITS.bytes) {
            throw refuse(413, `An answer has at most ${RPC_LIMITS.bytes / 1024 / 1024} MB.`);
        }

        return JSON.parse(this.#deps.redact(text, step.conversationId)) as unknown;
    }
}
