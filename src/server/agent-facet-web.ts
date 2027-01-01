/**
 * `web.agentFacet(...)` and `web.agentRpc(...)`: per-session agent facets (`api/agent-facet.ts`, `agent-facet-host.ts`).
 * `extension-web.ts` calls `registerAgentFacetOnWeb` for each module version only while the `agentFacets` depth flag is
 * on, and `app.ts` calls `createAgentFacets` once at start under the same flag. With the flag off, none of this runs.
 *
 * A facet is the owner's trusted code, as a server module is. Its process contains its faults, hangs, and memory, and has
 * no reference to the server's objects: it is not a sandbox.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { ConversationId, Registry } from "@earendil-works/pi-durable";
import { agentEnv } from "./agent-env.ts";
import {
    AgentFacetHost,
    FACET_KEY,
    facetOptions,
    type FacetHostDeps,
    type FacetRegistration,
} from "./agent-facet-host.ts";
import { facetEntry, facetNpmHook } from "./agent-facet-loader.ts";
import type { PocketApp } from "./app.ts";
import type { DepthWebPart } from "./extension-web.ts";
import type { ExtensionWeb } from "./host.ts";
import { npmHooks } from "./npm-hooks.ts";

/** The heap of an agent's process while facets are on: a facet that uses up memory ends only that process. */
export const FACET_HEAP_MB = 2048;

/** The app's agent facets (`app.depth.agentFacets`). */
export interface AgentFacets {
    readonly host: AgentFacetHost;
    /** The server stops: dispose every facet. */
    close(): Promise<void>;
}

/**
 * The environment of an agent's process while facets are on: the agents' own (`agent-env.ts`, without what is there for
 * Pi Pocket alone), with a memory limit for that process, which its commands do not get (`agent-worker.ts`).
 */
export function facetProcessEnv(): NodeJS.ProcessEnv {
    const env = agentEnv();
    const options = env.NODE_OPTIONS ?? "";

    return {
        ...env,
        // The process's own file threads, as the server's: its commands get the person's (`begin`).
        UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE,
        NODE_OPTIONS: `${options} --max-old-space-size=${FACET_HEAP_MB}`.trim(),
        PI_POCKET_FACET_NODE_OPTIONS: options,
    };
}

/**
 * Once, when the app opens, with `agentFacets` on. `registry` is where the facets' extensions go: without it (until the
 * app passes it), facets load and are checked, but Pi gets none of their tools.
 */
export function createAgentFacets(app: PocketApp, registry?: Registry): AgentFacets {
    const folder = join(app.dataDir, "agent-facets");

    // Copies of an earlier run: no process of this one loaded them.
    try {
        rmSync(folder, { recursive: true, force: true });
    } catch (error) {
        app.log(`Old copies of agent facets stay in ${folder}: ${String(error)}`);
    }

    const deps: FacetHostDeps = {
        folder,
        processes: app.agentProcesses,
        registry,
        webs: {
            live: (file) => app.webs.live(file),
            serviceOf: (name) => app.webs.serviceOf(name),
        },
        people: {
            requester(id) {
                const user = app.steeringUser(id, app.attribution.requesterOf(id));

                return user === undefined ? undefined : { id: user.id, role: user.role };
            },
            audience: (id) =>
                app.config.users
                    .filter((user) => app.canSee(user, id))
                    .map((user) => ({ id: user.id, role: user.role })),
        },
        session: (id: ConversationId) => ({
            cwd: app.cwdOf(id),
            isSubagent: app.parentOf(id) !== undefined,
            isolated: app.isIsolatedConversation(id) || app.linkedSessions.role(id) === "isolated",
        }),
        knots: () => app.depth.knots?.api,
        data: () => app.data,
        redact: (text, id) => app.hidden.replaceJson(text, id),
        log: (line) => app.log(line),
        notice: (message) => app.notice("warning", message),
    };
    const host = new AgentFacetHost(deps);

    app.agentProcesses.facets = {
        env: facetProcessEnv,
        said: (process, said) => host.said(process, said),
    };

    const unhook = app.loaderHooks.register("agent-facets", {
        async onBeforeStageActivate(stage) {
            const trial = host.trial(stage.module);

            // Its facet loads before the change goes live: one that does not load stops the change.
            if (trial !== undefined) {
                await host.prepare(trial, (path) => stage.change.files.get(path));
            }
        },
        onAfterStagePublish: (stage) => host.sync(stage.module, stage.file),
        onModuleDispose: ({ module, reason }) => host.disposed(module, reason),
    });
    const unreview = npmHooks.register("agent-facets", facetNpmHook);

    return {
        host,
        close: async () => {
            unhook();
            unreview();
            host.close();
            app.agentProcesses.facets = undefined;
        },
    };
}

/** Adds `web.agentFacet` and `web.agentRpc` to one module version while it loads. */
export function registerAgentFacetOnWeb(
    web: ExtensionWeb,
    seam: DepthWebPart,
    facets: AgentFacets,
): void {
    const registration = (): FacetRegistration => {
        const known = seam.part.depth.get(FACET_KEY) as FacetRegistration | undefined;

        if (known !== undefined) {
            return known;
        }

        const reg: FacetRegistration = {
            module: seam.module,
            file: seam.file,
            directory: seam.directory,
            part: seam.part,
            facet: undefined,
            rpc: undefined,
            settings: () => {
                const values: Record<string, unknown> = {};

                for (const field of seam.webs.settingsOf(seam.module) ?? []) {
                    if (!("secret" in field && field.secret === true)) {
                        values[field.name] = web.setting(field.name);
                    }
                }

                return values;
            },
            gone: false,
        };

        seam.part.depth.set(FACET_KEY, reg);
        web.onDispose(() => {
            reg.gone = true;
        });
        facets.host.registered(reg);

        return reg;
    };

    web.agentFacet = (entry, options) => {
        seam.open("agentFacet");

        const reg = registration();

        if (reg.facet !== undefined) {
            throw new Error("web.agentFacet: a module has one agent facet; declare it once");
        }

        reg.facet = Object.freeze({
            entry: facetEntry(seam.module, entry),
            options: facetOptions(options),
        });
    };

    web.agentRpc = (handlers) => {
        seam.open("agentRpc");

        const reg = registration();

        if (reg.rpc !== undefined) {
            throw new Error("web.agentRpc: declare the handlers once");
        }

        if (
            typeof handlers !== "object" ||
            handlers === null ||
            !Object.values(handlers).every((handler) => typeof handler === "function")
        ) {
            throw new TypeError("web.agentRpc needs an object of handler functions, by method");
        }

        reg.rpc = Object.freeze({ ...handlers });
    };
}
