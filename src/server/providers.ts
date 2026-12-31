/**
 * Model providers: which ones Pi knows, whether each is signed in, and sign-ins run from the app. A sign-in asks its
 * questions (an API key, a code, a choice) through the tabs of the person who started it. Pi Pocket shares Pi's own
 * sign-ins (`~/.pi/agent/auth.json`).
 *
 * A subscription's sign-in (OAuth) counts as signed in for as long as it is stored, even once it can no longer be
 * renewed. So each is asked afresh (the Providers sheet, a model PiP or a subagent on another model is about to use, a
 * run that failed on it): one its provider refuses to renew is marked as needing sign-in, the model menu marks its
 * models, PiP and subagents on other models refuse them, and the owner is told, until someone signs in again. A
 * session's own run, a subagent on its model, and titles are not checked first: they try the model, and a run that
 * fails on it marks it.
 */
import { randomUUID } from "node:crypto";
import type { AuthPrompt } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { describe, HttpError } from "./errors.ts";
import { ModelRefresh } from "./model-refresh.ts";
import { PI_ONLY_PROVIDERS } from "./pi-only-providers.ts";

/** How long asking a provider's sign-in afresh may take: a renewal's own limit is 15 seconds. */
const CHECK_MS = 20_000;

/**
 * What a provider's token endpoint says when it will not renew a sign-in (OAuth's error codes, or a 400 or 401 from
 * it), as opposed to a network, a proxy, or a server that failed on the way.
 */
const REFUSED =
    /invalid_grant|invalid_token|invalid_client|unauthorized_client|revoked|expired|reauth|sign in again|log ?in again|\b40[01]\b/i;

/** What a failed run says when its provider's sign-in could not be renewed (pi-ai's `ModelsError`), and whose. */
const RENEWAL_FAILED = /OAuth (?:refresh|auth derivation) failed for ([\w.-]+)/;

/** A row of the Providers sheet. `piOnly`: why Pi Pocket does not offer its sign-in; `about`: its line, given. */
export type ProviderRow = {
    id: string;
    name: string;
    configured: boolean;
    source: string | null;
    label: string | null;
    apiKey: boolean;
    oauth: string | null;
    piOnly?: string;
    about?: string;
    models: number;
    classifiers: number;
    needsSignIn?: string;
};

/** An error and its causes, as one line. */
function chain(error: unknown): string {
    const parts: string[] = [];
    let each: unknown = error;

    for (let depth = 0; each !== undefined && each !== null && depth < 5; depth++) {
        parts.push(each instanceof Error ? each.message : String(each));
        each = each instanceof Error ? each.cause : undefined;
    }

    return parts.join(": ").replace(/\s+/g, " ").slice(0, 300);
}

/** A network or TLS failure on the way, which says nothing about the sign-in (a certificate can be "expired" too). */
const ON_THE_WAY =
    /certificate|fetch failed|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket|timed? ?out|aborted/i;

/** Whether an error from asking a sign-in means the provider refused to renew it (not a network or timeout). */
export function renewalRefused(error: unknown): boolean {
    if (
        (error as { code?: unknown } | undefined)?.code !== "oauth" ||
        !(error instanceof Error) ||
        error.cause === undefined
    ) {
        return false;
    }

    const said = chain(error.cause);

    return REFUSED.test(said) && !ON_THE_WAY.test(said);
}

interface AuthFlow {
    id: string;
    userId: string;
    prompts: Map<
        string,
        { resolve: (value: string) => void; reject: (error: Error) => void; requiresKey: boolean }
    >;
    abort: AbortController;
}

export class Providers {
    readonly #app: PocketApp;
    readonly #flows = new Map<string, AuthFlow>();
    readonly modelRefresh: ModelRefresh;
    /** Providers whose sign-in could not be renewed, and what they said. In memory: asked again after a restart. */
    readonly #expired = new Map<string, string>();
    /** Checks under way, by provider, so asking twice at once asks once. */
    readonly #checking = new Map<string, Promise<string | undefined>>();
    /**
     * Each provider's sign-ins and sign-outs here, counted: a check that began before one does not mark what it ended
     * (a sign-in that just worked would be marked as expired again).
     */
    readonly #signIns = new Map<string, number>();

    constructor(app: PocketApp) {
        this.#app = app;
        this.modelRefresh = new ModelRefresh(app);
    }

    /** How many sign-ins and sign-outs here a provider has had: a limit that one account hit is not the next one's. */
    signInEpoch(providerId: string): number {
        return this.#signIns.get(providerId) ?? 0;
    }

    /** Why a provider's sign-in needs a person to sign in again, as last asked; undefined when it does not. */
    needsSignIn(providerId: string): string | undefined {
        return this.#expired.get(providerId);
    }

    /**
     * Ask a provider's sign-in afresh. A subscription's (OAuth) near its end is renewed, as a request would renew it;
     * one the provider refuses to renew is marked as needing sign-in, and one that works again is cleared. A network
     * that fails on the way changes nothing. Returns why it needs signing in, if it does.
     */
    check(providerId: string): Promise<string | undefined> {
        let pending = this.#checking.get(providerId);

        if (pending === undefined) {
            pending = this.#check(providerId).finally(() => this.#checking.delete(providerId));
            this.#checking.set(providerId, pending);
        }

        return pending;
    }

    async #check(providerId: string): Promise<string | undefined> {
        const models = this.#app.models;
        const began = this.#signIns.get(providerId) ?? 0;

        if (!models.isUsingOAuth(providerId)) {
            this.#clear(providerId);

            return undefined;
        }

        try {
            await models.getAuth(providerId, { signal: AbortSignal.timeout(CHECK_MS) });
            this.#clear(providerId);
        } catch (error) {
            if (renewalRefused(error) && (this.#signIns.get(providerId) ?? 0) === began) {
                this.#mark(providerId, chain((error as Error).cause));
            }
        }

        return this.#expired.get(providerId);
    }

    /**
     * Ask every subscription's sign-in afresh, as the Providers sheet opens, waiting `waitMs` at most: a renewal can take
     * seconds, and a mark found later reaches the sheet with the models it marks.
     */
    async checkAll(waitMs = CHECK_MS): Promise<void> {
        const { models, modelProviders } = this.#app;
        const checks = Promise.all([
            ...modelProviders
                .withOutsideSignIn()
                .map((provider) => this.checkOutside(provider).catch(() => undefined)),
            ...models
                .getProviders()
                .filter((provider) => models.isUsingOAuth(provider.id))
                .map((provider) => this.check(provider.id).catch(() => undefined)),
        ]);
        let timer: NodeJS.Timeout | undefined;

        await Promise.race([
            checks,
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, waitMs);
            }),
        ]).finally(() => clearTimeout(timer));
    }

    /**
     * Ask a provider for its sign-in in another program (`NativeProviderOptions.signIn`), such as Claude Code's: the
     * person signs in and out there. After a change, tabs get its models.
     */
    async checkOutside(providerId: string): Promise<void> {
        const { modelProviders, models } = this.#app;
        const signIn = modelProviders.signInOf(providerId);

        if (signIn === undefined) {
            return;
        }

        const known = models.getProviderAuthStatus(providerId).configured;
        const changed = (await signIn.check()) === true;

        // Another version, or none, can be there by now.
        if (modelProviders.signInOf(providerId) !== signIn) {
            return;
        }

        if (changed) {
            await models.refresh({
                allowNetwork: process.env.PI_OFFLINE === undefined,
                providers: [providerId],
            });

            if (known) {
                this.#signedInOrOut(providerId);
            } else {
                // Not signed in as far as known, as at the first look after a start: the last known numbers stay, but
                // nothing waits for an old limit, as the person can have another account now.
                this.#app.limits.reset(providerId);
            }

            this.#changed();
        }

        // Also when the plan went while the server was off.
        if (modelProviders.hasUsage(providerId) === false) {
            this.#app.usage.forget(providerId);
            this.#app.usageRefresher.forget(providerId);
        }
    }

    /** A run failed with `detail`: when its provider's sign-in could not be renewed, ask it, to mark it. */
    runFailed(detail: unknown): void {
        const provider = typeof detail === "string" ? RENEWAL_FAILED.exec(detail)?.[1] : undefined;

        if (provider !== undefined && this.#app.models.getProvider(provider) !== undefined) {
            void this.check(provider).catch(() => {});
        }
    }

    /** A run was answered by a provider's model: when it was marked, ask it again, which clears a mark that is stale. */
    runAnswered(providerId: string): void {
        if (this.#expired.has(providerId)) {
            void this.check(providerId).catch(() => {});
        }
    }

    /**
     * Why Pi may not use a model now, in words for Pi to pass on: it is not known here, its provider is not signed in,
     * or its sign-in expired. `fresh` asks the provider's sign-in again first. Undefined when it may be used.
     */
    async problem(ref: ModelRef, fresh = false): Promise<string | undefined> {
        const models = this.#app.models;
        const name = models.getProvider(ref.provider)?.name ?? ref.provider;

        if (models.getModel(ref.provider, ref.modelId) === undefined) {
            return `${ref.provider}/${ref.modelId} is not a model known here`;
        }

        if (!models.hasConfiguredAuth(ref.provider)) {
            return `${name} is not signed in`;
        }

        const expired = fresh ? await this.check(ref.provider) : this.needsSignIn(ref.provider);

        return expired === undefined
            ? undefined
            : `the sign-in to ${name} expired and could not be renewed: a person must sign in again (Providers)`;
    }

    #mark(providerId: string, why: string): void {
        const known = this.#expired.has(providerId);

        this.#expired.set(providerId, why);

        if (!known) {
            const name = this.#app.models.getProvider(providerId)?.name ?? providerId;

            // The owner's to fix: only they sign in.
            this.#app.ownerNotice(
                "warning",
                `The sign-in to ${name} expired and could not be renewed. Sign in again in Providers; until then sessions on its models fail, and PiP and subagents on other models do not use them.`,
            );
            this.#changed();
        }
    }

    #clear(providerId: string): void {
        if (this.#expired.delete(providerId)) {
            this.#changed();
        }
    }

    /** A sign-in or sign-out here: no mark stays, and a check under way leaves none. */
    #signedInOrOut(providerId: string): void {
        this.#signIns.set(providerId, (this.#signIns.get(providerId) ?? 0) + 1);
        this.#expired.delete(providerId);
        // What a gate knew of a limit was about the account that is gone.
        this.#app.limits.reset(providerId);
        // And so were the numbers of its last response.
        this.#app.usage.forget(providerId);
        this.#app.usageRefresher.forget(providerId);
    }

    /** A mark came or went: tabs get the models marked again, and sessions' views their model's state. */
    #changed(): void {
        void this.#sendModels().catch((error: unknown) =>
            this.#app.log(`Models not sent: ${describe(error)}`),
        );
        this.#app.refreshViews();
        this.#app.providersChanged();
    }

    /** Every provider and its sign-in. What a provider said when it refused to renew one is for the `owner` only. */
    list(owner = false): ProviderRow[] {
        const models = this.#app.models;

        const listed = models.getProviders().map((provider) => {
            const status = models.getProviderAuthStatus(provider.id);
            const expired = this.#expired.get(provider.id);
            const auth = (
                provider as {
                    auth?: { apiKey?: unknown; oauth?: { name?: string; loginLabel?: string } };
                }
            ).auth;
            const piOnly = PI_ONLY_PROVIDERS[provider.id];
            // Its sign-in is in another program, not here.
            const outside = this.#app.modelProviders.signInOf(provider.id) !== undefined;
            const about = this.#app.modelProviders.about(provider.id);

            return {
                id: provider.id,
                name: provider.name,
                configured: status.configured,
                source: status.source ?? null,
                label: status.label ?? null,
                apiKey: auth?.apiKey !== undefined && !outside,
                // A module's provider under a Pi-only id keeps its key, never the sign-in that `startLogin` refuses.
                oauth:
                    auth?.oauth === undefined || piOnly !== undefined
                        ? null
                        : (auth.oauth.loginLabel ?? auth.oauth.name ?? "Subscription"),
                ...(piOnly === undefined ? {} : { piOnly: piOnly.reason }),
                ...(about === undefined ? {} : { about }),
                models: models.getModels(provider.id).length,
                classifiers: models.getModelsOfType("classifier", provider.id).length,
                ...(expired === undefined
                    ? {}
                    : { needsSignIn: owner ? expired : "its provider would not renew it" }),
            };
        });
        // The Pi-only providers Pi Pocket took out of Pi's runtime: a row that says why, with no sign-in. One that Pi
        // itself signed in to on this machine keeps its sign-in in auth.json, which Pi Pocket neither uses nor removes.
        const piOnly = Object.entries(PI_ONLY_PROVIDERS)
            .filter(([id]) => !listed.some((provider) => provider.id === id))
            .map(([id, { name, reason }]) => {
                const stored = models.getProviderAuthStatus(id).source === "stored";

                return {
                    id,
                    name,
                    configured: false,
                    source: stored ? "stored" : null,
                    label: null,
                    apiKey: false,
                    oauth: null,
                    piOnly: reason,
                    about: stored
                        ? "Pi's sign-in is stored · Pi Pocket does not use it"
                        : "not offered in Pi Pocket",
                    models: 0,
                    classifiers: 0,
                };
            });

        return [...listed, ...piOnly];
    }

    startLogin(user: User, providerId: string, type: "api_key" | "oauth"): string {
        const app = this.#app;
        const piOnly = PI_ONLY_PROVIDERS[providerId];

        // Pi's own client for it is Pi's alone, and a key under its id would take the place of Pi's sign-in in auth.json.
        if (
            piOnly !== undefined &&
            (type === "oauth" || app.models.getProvider(providerId) === undefined)
        ) {
            throw new HttpError(400, piOnly.reason);
        }

        const outside = app.modelProviders.signInOf(providerId);

        if (outside !== undefined) {
            throw new HttpError(400, outside.help);
        }

        // An endpoint's key goes in its form, which keeps it to its address. A sign-in open here would
        // also hold Pi's queue of the endpoint's sign-ins, and with it every endpoint save.
        if (app.customProviders.list().some((each) => each.id === providerId)) {
            throw new HttpError(400, "Change an endpoint's key with its Edit button.");
        }

        const flow: AuthFlow = {
            id: randomUUID(),
            userId: user.id,
            prompts: new Map(),
            abort: new AbortController(),
        };

        this.#flows.set(flow.id, flow);

        // Its name, as the Providers sheet shows it, for the dialog's title and the notice when it worked.
        const providerName = app.models.getProvider(providerId)?.name ?? providerId;

        const send = (data: Record<string, unknown>) => {
            for (const client of app.clients) {
                if (client.user.id === user.id) {
                    client.send("auth", { flowId: flow.id, providerId, providerName, ...data });
                }
            }
        };

        let lastPromptType: AuthPrompt["type"] | undefined;

        const interaction = {
            signal: flow.abort.signal,
            prompt: (prompt: AuthPrompt) =>
                new Promise<string>((resolvePrompt, rejectPrompt) => {
                    const promptId = randomUUID();

                    lastPromptType = prompt.type;
                    flow.prompts.set(promptId, {
                        resolve: resolvePrompt,
                        reject: rejectPrompt,
                        requiresKey: type === "api_key" && prompt.type === "secret",
                    });
                    const { signal, ...shown } = prompt;

                    signal?.addEventListener("abort", () => {
                        flow.prompts.delete(promptId);
                        send({ step: "prompt-closed", promptId });
                        rejectPrompt(new Error("cancelled"));
                    });
                    send({ step: "prompt", promptId, prompt: shown });
                }),
            notify: (event: unknown) => send({ step: "event", event }),
        };

        void this.#signIn(providerId, type, interaction)
            .then(
                () => send({ step: "done", ok: true }),
                (error: unknown) =>
                    send({
                        step: "done",
                        ok: false,
                        loginType: type,
                        error:
                            type === "oauth" && lastPromptType === "manual_code"
                                ? "That code was not accepted."
                                : "Sign-in did not finish. Try again.",
                        details: describe(error),
                    }),
            )
            .finally(() => this.#flows.delete(flow.id));

        return flow.id;
    }

    answerLogin(user: User, flowId: string, promptId: string, value: string | undefined): void {
        const flow = this.#flows.get(flowId);

        if (flow === undefined || flow.userId !== user.id) {
            throw new HttpError(404, "No such login");
        }

        const prompt = flow.prompts.get(promptId);

        if (prompt === undefined) {
            throw new HttpError(404, "No such prompt");
        }

        if (prompt.requiresKey && value !== undefined && value.trim() === "") {
            throw new HttpError(400, "Enter an API key.");
        }

        flow.prompts.delete(promptId);

        if (value === undefined) {
            prompt.reject(new Error("cancelled"));
            flow.abort.abort();
        } else {
            prompt.resolve(value);
        }
    }

    /** Stop a sign-in its person gave up on, whether or not it is asking something. */
    cancelLogin(user: User, flowId: string): void {
        const flow = this.#flows.get(flowId);

        if (flow === undefined || flow.userId !== user.id) {
            return;
        }

        for (const prompt of flow.prompts.values()) {
            prompt.reject(new Error("cancelled"));
        }

        flow.prompts.clear();
        flow.abort.abort();
    }

    /** Keep `key` as the provider's API-key sign-in, as the API key button does: an endpoint's key, say. */
    storeApiKey(providerId: string, key: string): Promise<void> {
        return this.#signIn(providerId, "api_key", {
            prompt: () => Promise.resolve(key),
            notify: () => {},
        });
    }

    /**
     * Put back the API key that a refused save took at sign-in count `epoch`, unless a sign-in or
     * sign-out came since or auth.json has a key again (Pi in a terminal). Checked in Pi's own queue
     * of sign-ins, after those that came first.
     */
    async restoreApiKey(providerId: string, key: string, epoch: number): Promise<void> {
        let newer = false;

        await this.#signIn(providerId, "api_key", {
            prompt: async () => {
                newer =
                    this.signInEpoch(providerId) !== epoch ||
                    (await this.#app.models.listCredentials()).some(
                        (each) => each.providerId === providerId,
                    );

                if (newer) {
                    throw new Error("A newer sign-in came meanwhile.");
                }

                return key;
            },
            notify: () => {},
        }).catch((error: unknown) => {
            if (!newer) {
                throw error;
            }
        });
    }

    /** Pi's sign-in, then what each sign-in here does: no mark or limit of the account before stays, and tabs know. */
    async #signIn(
        providerId: string,
        type: "api_key" | "oauth",
        interaction: Parameters<PocketApp["models"]["login"]>[2],
    ): Promise<void> {
        // Sign-ins that identify the installation (ChatGPT) get the ID Pi keeps for it, the same as Pi's own login.
        await this.#app.models.login(providerId, type, interaction, {
            getDeviceId: () => this.#app.settings.getOrCreateDeviceId(),
        });
        await this.#app.models.getAvailable().catch(() => []);
        this.#signedInOrOut(providerId);
        this.#changed();
    }

    async logout(providerId: string): Promise<void> {
        // Pi's own sign-in, which Pi Pocket does not use: it is Pi's to remove.
        if (
            PI_ONLY_PROVIDERS[providerId] !== undefined &&
            this.#app.models.getProvider(providerId) === undefined
        ) {
            throw new HttpError(400, `${PI_ONLY_PROVIDERS[providerId]!.reason} Sign out in Pi.`);
        }

        await this.#app.models.logout(providerId);
        await this.#app.models.getAvailable().catch(() => []);
        this.#signedInOrOut(providerId);
        this.#changed();
    }

    /** A manual catalog reload reached a new snapshot: every picker and session view gets it. */
    modelsChanged(): void {
        this.#changed();
    }

    /** Every tab gets the models available now, marked when their sign-in needs renewing. */
    async #sendModels(): Promise<void> {
        const models = await this.#app.modelList();

        for (const client of this.#app.clients) {
            client.send("models", models);
        }
    }

    close(): void {
        this.modelRefresh.close();

        for (const flow of this.#flows.values()) {
            flow.abort.abort();
        }
    }
}
