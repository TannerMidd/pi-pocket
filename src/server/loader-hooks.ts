/**
 * Hooks of the module loader (`reload.ts`, `extension-web.ts`) and of staged drop-in changes (`staged-dropins.ts`), for
 * the depth tracks (`depth-contracts.md`): a track registers its hooks here and never edits those files. With no hook
 * registered (every depth flag off), each runner does nothing, and the loader behaves as in 1.0.0-beta.3.
 *
 * Frozen after Day 0.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { describe } from "./errors.ts";
import type { Staged } from "./staged-dropins.ts";

/** One staged change of a drop-in (`ExtensionLoader.applyStaged`). */
export interface StageEvent {
    /** The drop-in folder. */
    readonly directory: string;
    /** `<module>.ts`. */
    readonly file: string;
    readonly module: string;
    /** The version that goes live. On Undo, `change.undo` is true and `change.recorded` has what the hooks kept. */
    readonly change: Staged;
}

/** A version that loaded at once (a start, a save, a turn on) and went live: no staged change took it there. */
export interface LoadEvent {
    readonly module: string;
    readonly file: string;
    /** The version's `WebPart` (what the depth tracks registered is in `part.depth`). */
    readonly part: { readonly depth: ReadonlyMap<string, unknown> };
}

/** How a hook takes back what `onBeforeStageActivate` did, when the change fails after it. */
export type StageRollback = () => void | Promise<void>;

export type ModuleDisposeReason = "reload" | "off" | "stop";

export interface LoaderHook {
    /**
     * Facts kept with the change in `.staged/<module>/applied/change.json` (`extra.<hook name>`), before its files go
     * live: digests or ids that its Undo needs (a store snapshot id, before and after build digests). JSON only.
     */
    extraDigests?(stage: StageEvent): Readonly<Record<string, JsonValue>> | undefined;
    /**
     * Lines for the owner's approval card of a drop-in version (turn on, staged first activation), before any of its
     * code runs: what it declares that the owner must see (an owned store). They go into the card, and so its digest.
     */
    reviewLines?(stage: StageEvent): readonly string[];
    /**
     * The new version's setup ran from memory and passed its checks; its files are not live yet. Throw to refuse the
     * change (the owner sees the message). Return how to take back what it did, if a later step fails.
     */
    onBeforeStageActivate?(stage: StageEvent): void | StageRollback | Promise<void | StageRollback>;
    /** The staged version runs and its files are in place. Errors go to the log. */
    onAfterStagePublish?(stage: StageEvent): void | Promise<void>;
    /**
     * A version that loaded at once passed every check and is live now, in the same step: it may bind what it declared.
     * It must not wait. Errors go to the log.
     */
    onLoadPublish?(load: LoadEvent): void;
    /** A staged Undo went live (after `onAfterStagePublish`). Errors go to the log. */
    onStageUndo?(stage: StageEvent): void | Promise<void>;
    /** A staged removal or the withdrawal of a first activation went live: the module's files are gone. */
    onStageWithdraw?(stage: StageEvent): void | Promise<void>;
    /** A version of a module goes: replaced, turned off, or the server stopping. Errors go to the log. */
    onModuleDispose?(event: {
        readonly module: string;
        readonly file: string;
        readonly reason: ModuleDisposeReason;
    }): void | Promise<void>;
}

/** The hooks of one app, by name (a track's own: `owned-stores`, `agent-facets`, `dep-builder`, `knots`). */
export class LoaderHooks {
    readonly #hooks = new Map<string, LoaderHook>();
    #log: (message: string) => void;

    constructor(log: (message: string) => void = () => {}) {
        this.#log = log;
    }

    /** Add or replace the hooks named `name`. Returns how to take them out. */
    register(name: string, hook: LoaderHook): () => void {
        this.#hooks.set(name, hook);

        return () => {
            if (this.#hooks.get(name) === hook) {
                this.#hooks.delete(name);
            }
        };
    }

    get empty(): boolean {
        return this.#hooks.size === 0;
    }

    /** What every hook keeps with the change, or undefined when none keeps anything. */
    extraDigests(
        stage: StageEvent,
    ): Record<string, Readonly<Record<string, JsonValue>>> | undefined {
        let extra: Record<string, Readonly<Record<string, JsonValue>>> | undefined;

        for (const [name, hook] of this.#hooks) {
            const kept = hook.extraDigests?.(stage);

            if (kept !== undefined) {
                (extra ??= {})[name] = kept;
            }
        }

        return extra;
    }

    /** The lines of every hook, in the order the hooks were registered. A hook that throws refuses the card. */
    reviewLines(stage: StageEvent): string[] {
        const lines: string[] = [];

        for (const hook of this.#hooks.values()) {
            lines.push(...(hook.reviewLines?.(stage) ?? []));
        }

        return lines;
    }

    /** Runs every `onBeforeStageActivate`; when one throws, takes back those before it and throws. */
    async beforeStageActivate(stage: StageEvent): Promise<(() => Promise<void>) | undefined> {
        const done: StageRollback[] = [];

        const rollback = async () => {
            for (const back of done.splice(0).reverse()) {
                try {
                    await back();
                } catch (error) {
                    this.#log(`A depth hook could not take back its step: ${describe(error)}`);
                }
            }
        };

        for (const hook of this.#hooks.values()) {
            try {
                const back = await hook.onBeforeStageActivate?.(stage);

                if (typeof back === "function") {
                    done.push(back);
                }
            } catch (error) {
                await rollback();

                throw error;
            }
        }

        return done.length === 0 ? undefined : rollback;
    }

    async afterStagePublish(stage: StageEvent): Promise<void> {
        await this.#each("onAfterStagePublish", (hook) => hook.onAfterStagePublish?.(stage));

        if (stage.change.undo) {
            await this.#each("onStageUndo", (hook) => hook.onStageUndo?.(stage));
        }
    }

    loadPublished(load: LoadEvent): void {
        for (const [name, hook] of this.#hooks) {
            try {
                hook.onLoadPublish?.(load);
            } catch (error) {
                this.#log(`The ${name} hook onLoadPublish failed: ${describe(error)}`);
            }
        }
    }

    withdrawn(stage: StageEvent): Promise<void> {
        return this.#each("onStageWithdraw", (hook) => hook.onStageWithdraw?.(stage));
    }

    moduleDisposed(module: string, file: string, reason: ModuleDisposeReason): Promise<void> {
        return this.#each("onModuleDispose", (hook) =>
            hook.onModuleDispose?.({ module, file, reason }),
        );
    }

    async #each(what: string, run: (hook: LoaderHook) => unknown): Promise<void> {
        for (const [name, hook] of this.#hooks) {
            try {
                await run(hook);
            } catch (error) {
                this.#log(`The ${name} hook ${what} failed: ${describe(error)}`);
            }
        }
    }
}
