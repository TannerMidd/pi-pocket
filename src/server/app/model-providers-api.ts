/**
 * The model providers that extension modules register with Pi's runtime (`host.registerModelProvider`,
 * `host.registerNativeProvider`), what is left of a provider's limits (`host.reportUsage`), and what it may know of a
 * request (`host.requestPlace`). Which models people and Pi may use, limits, spend, and Pi Pocket's own sign-ins stay
 * with core: a provider only answers requests.
 */
import type { Provider } from "@earendil-works/pi-ai";
import type { ModelRuntime, ProviderConfig } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import { describe } from "../errors.ts";
import { untilAborted } from "../folder-waits.ts";
import type {
    NativeProviderOptions,
    OutsideSignIn,
    ProviderUsage,
    RequestPlace,
    UsageLimit,
} from "../host.ts";
import { measure, type UsageWindow, windowName } from "../usage.ts";

/** How long the server's start waits for the models of the last time, and its stop for a provider to end. */
const LIMIT_MS = 5000;

/** How many limits of one provider the Usage panel takes. */
const MAX_LIMITS = 12;

/** What this needs of the app's private state. */
type Access = {
    log: (line: string) => void;
    closing: () => boolean;
    /** The runtime's providers changed: what was kept of its models is old. */
    changed: () => void;
    /** The conversation whose run or compaction sends requests under a provider session id. */
    conversationOf: (sessionId: string) => Promise<number | undefined>;
};

type Registration = {
    token: symbol;
    put: (models: ModelRuntime) => void;
    native?: NativeProviderOptions;
};

/** `work`, or the end of `LIMIT_MS`. */
async function within(work: Promise<unknown>): Promise<void> {
    let timer: NodeJS.Timeout | undefined;

    await Promise.race([
        work,
        new Promise<void>((resolve) => {
            timer = setTimeout(resolve, LIMIT_MS);
        }),
    ]).finally(() => clearTimeout(timer));
}

/** What a module says of a provider's limits, as the Usage panel has it. A limit that makes no sense is left out. */
function toWindows(limits: readonly UsageLimit[]): UsageWindow[] {
    const windows = new Map<string, UsageWindow>();

    for (const { minutes, used, resetAt, model, reached } of limits.slice(0, MAX_LIMITS)) {
        const only = model?.trim().toLowerCase().slice(0, 40);

        if (!Number.isInteger(minutes) || minutes <= 0 || !(used >= 0) || only === "") {
            continue;
        }

        const { tag, label } = windowName(minutes);
        const id = only === undefined ? tag : `${tag}_${only}`;

        if (!windows.has(id)) {
            windows.set(id, {
                id,
                tag,
                label:
                    only === undefined
                        ? label
                        : `${label} (${only[0]!.toUpperCase()}${only.slice(1)})`,
                ...measure(100 - Math.min(100, used), used >= 100 || reached === true),
                ...(Number.isFinite(resetAt) ? { resetAt } : {}),
                ...(only === undefined ? {} : { model: only }),
            });
        }
    }

    return [...windows.values()];
}

export class ModelProviders {
    readonly #app: PocketApp;
    readonly #access: Access;
    /** Each provider's registrations, newest last: the newest is in Pi's runtime, and removing it puts back the one before. */
    readonly #registrations = new Map<string, Registration[]>();
    /** Native providers that load their models of the last time. */
    readonly #loading = new Set<Promise<void>>();

    constructor(app: PocketApp, access: Access) {
        this.#app = app;
        this.#access = access;
    }

    register(provider: string, config: ProviderConfig): () => void {
        return this.#add(provider, {
            token: Symbol(provider),
            put: (models) => models.registerProvider(provider, config),
        });
    }

    registerNative(provider: Provider, options: NativeProviderOptions = {}): () => void {
        const { signIn } = options;

        if (typeof provider?.id !== "string" || typeof provider.streamSimple !== "function") {
            throw new Error(
                "host.registerNativeProvider: give it a provider, as createProvider makes",
            );
        }

        if (
            signIn !== undefined &&
            (typeof signIn.check !== "function" || typeof signIn.help !== "string")
        ) {
            throw new Error(
                "host.registerNativeProvider: signIn has check, a function, and help, a text",
            );
        }

        return this.#add(provider.id, {
            token: Symbol(provider.id),
            put: (models) => models.registerNativeProvider(provider),
            native: options,
        });
    }

    /** How the person signs in to a provider in another program; undefined for one with a sign-in here, or none. */
    signInOf(provider: string): OutsideSignIn | undefined {
        return this.#registrations.get(provider)?.at(-1)?.native?.signIn;
    }

    /** What a provider with its sign-in elsewhere says of it, for its row. */
    about(provider: string): string | undefined {
        try {
            return this.signInOf(provider)?.about?.()?.slice(0, 300);
        } catch (error) {
            this.#access.log(`Model provider ${provider}: about failed: ${describe(error)}`);

            return undefined;
        }
    }

    /** The providers in force whose sign-in is in another program. */
    withOutsideSignIn(): string[] {
        return [...this.#registrations.keys()].filter((id) => this.signInOf(id) !== undefined);
    }

    #usageOf(provider: string): ProviderUsage | undefined {
        return this.#registrations.get(provider)?.at(-1)?.native?.usage;
    }

    /** Whether the account of a provider with its own `usage` has limits; undefined for another one, or not known. */
    hasUsage(provider: string): boolean | undefined {
        try {
            return this.#usageOf(provider)?.available();
        } catch (error) {
            this.#access.log(`Model provider ${provider}: usage failed: ${describe(error)}`);

            return undefined;
        }
    }

    /** How to ask a provider with its own `usage` what is left, until the signal says to stop. */
    askUsage(provider: string): ((signal: AbortSignal) => Promise<UsageWindow[]>) | undefined {
        const usage = this.#usageOf(provider);

        return usage === undefined
            ? undefined
            : async (signal) => toWindows(await untilAborted(usage.ask(signal), signal));
    }

    /** What a native provider heard of its limits with an answer. A provider or a plan that is gone by now has none. */
    reportUsage(provider: string, limits: readonly UsageLimit[]): void {
        const windows = toWindows(limits);
        const { usage } = this.#app;

        if (
            windows.length > 0 &&
            this.#usageOf(provider) !== undefined &&
            this.hasUsage(provider) !== false
        ) {
            usage.recordWindows(provider, [...windows, ...usage.kept(provider, windows)]);
        }
    }

    async place(sessionId: string): Promise<RequestPlace | undefined> {
        const found = await this.#access.conversationOf(sessionId);

        if (found === undefined) {
            return undefined;
        }

        const app = this.#app;
        const conversationId = found as unknown as ConversationId;
        const cwd = app.cwdOf(conversationId);

        return Object.freeze({
            conversationId,
            session: app.rootOf(conversationId),
            // A workspace of an execution provider is not on this computer.
            ...(app.workspaceScheme(cwd) === undefined ? { folder: cwd } : {}),
            running: () => app.isBusy(conversationId),
        });
    }

    /** Before work goes on after a restart: the native providers have their models of the last time. */
    async loaded(): Promise<void> {
        await within(Promise.all(this.#loading));
    }

    /** After the harness is closed, as a request that ends before that would be stored as failed. */
    async close(): Promise<void> {
        const all = [...this.#registrations].flatMap(([id, each]) =>
            each.map((registration) => this.#end(id, registration, "stop")),
        );

        this.#registrations.clear();
        await within(Promise.all(all));
    }

    /**
     * A registration goes into Pi's runtime in place of the one in force, and stays until its removal. Pi merges a
     * config into the one before, so the one before goes first: a new version starts from its own config alone. When Pi
     * refuses it, the one before comes back and the registration throws.
     */
    #add(provider: string, registration: Registration): () => void {
        const { models } = this.#app;
        const registrations = this.#registrations.get(provider) ?? [];
        const previous = registrations.at(-1);

        if (previous !== undefined) {
            models.unregisterProvider(provider);
        }

        try {
            registration.put(models);
        } catch (error) {
            previous?.put(models);

            throw error;
        }

        // Only once Pi took it: a registration that failed has no removal, and must not stand in for the one before.
        registrations.push(registration);
        this.#registrations.set(provider, registrations);

        const loading = this.#changed(provider);

        if (registration.native !== undefined) {
            this.#loading.add(loading);
            void loading.finally(() => this.#loading.delete(loading));
        }

        return () => this.#remove(provider, registration.token);
    }

    /** A registration goes. When it was in force, the one before it (another module's, or an older version's) is back. */
    #remove(provider: string, token: symbol): void {
        const registrations = this.#registrations.get(provider);
        const index = registrations?.findIndex((each) => each.token === token) ?? -1;

        if (registrations === undefined || index < 0) {
            return;
        }

        const registration = registrations[index]!;

        // The modules go before the harness is closed: `close` ends this one after it.
        if (registration.native !== undefined && this.#access.closing()) {
            return;
        }

        const inForce = index === registrations.length - 1;

        registrations.splice(index, 1);

        if (registrations.length === 0) {
            this.#registrations.delete(provider);
        }

        if (inForce) {
            const { models } = this.#app;

            models.unregisterProvider(provider);

            try {
                registrations.at(-1)?.put(models);
            } catch (error) {
                this.#access.log(
                    `Model provider ${provider} could not be put back: ${describe(error)}`,
                );
            }

            void this.#changed(provider);
        }

        void this.#end(provider, registration, "removed");
    }

    async #end(
        provider: string,
        { native }: Registration,
        reason: "removed" | "stop",
    ): Promise<void> {
        try {
            await native?.close?.(reason);
        } catch (error) {
            this.#access.log(`Model provider ${provider}: close failed: ${describe(error)}`);
        }
    }

    /** Pi refreshes a provider locally once it changes: tabs get the models it has then, and sessions their state. */
    async #changed(provider: string): Promise<void> {
        this.#access.changed();

        if (this.#access.closing()) {
            return;
        }

        try {
            await this.#app.models.refresh({ allowNetwork: false, providers: [provider] });
        } catch (error) {
            this.#access.log(`Model provider ${provider} not refreshed: ${describe(error)}`);
        }

        if (this.#access.closing()) {
            return;
        }

        const { providers, models } = this.#app;

        providers.modelsChanged();

        // It was in use: ask whether it still can be. One that never was waits for the Providers sheet.
        if (this.signInOf(provider) !== undefined && models.getModels(provider).length > 0) {
            void providers.checkOutside(provider).catch(() => undefined);
        }
    }
}
