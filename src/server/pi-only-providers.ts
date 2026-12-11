/**
 * Providers that Pi signs in to only with its own OAuth client, which the provider approved for Pi alone. Pi's comment on
 * its Google client (`PI_GOOGLE_AI_ULTRA_CLIENT`, pi-coding-agent's `src/core/client-identity.ts`): "approved by Google
 * for pi only. Forks and other apps must register their own client." Pi's `ModelRuntime.create()` adds the Google AI
 * Ultra plan with that client, so Pi Pocket takes it out of its runtime before the first refresh: no sign-in, renewal,
 * or request of Pocket's goes through Pi's client. A sign-in that Pi itself stored in `auth.json` stays there, unread.
 */
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export const PI_ONLY_PROVIDERS: Readonly<Record<string, { name: string; reason: string }>> = {
    "google-ai-ultra": {
        name: "Google AI Ultra plan",
        reason: "Pi Pocket cannot use Pi's Google sign-in. Google approved it for Pi only.",
    },
};

/** The parts of Pi's `ModelRuntime` that hold its built-in providers: `refresh()` rebuilds `builtins` from the other. */
type Builtins = {
    defaultBuiltins?: unknown;
    builtins?: unknown;
    rebuildProviders?: unknown;
};

/** Take the Pi-only providers out of `runtime`. Throws when Pi changed how it keeps them, rather than keep one in. */
export function withoutPiOnlyProviders(runtime: ModelRuntime): ModelRuntime {
    const inner = runtime as unknown as Builtins;

    if (
        !(inner.defaultBuiltins instanceof Map) ||
        !(inner.builtins instanceof Map) ||
        typeof inner.rebuildProviders !== "function"
    ) {
        throw new Error(
            "Pi's ModelRuntime no longer keeps its built-in providers where Pi Pocket takes the Pi-only ones out",
        );
    }

    for (const id of Object.keys(PI_ONLY_PROVIDERS)) {
        inner.defaultBuiltins.delete(id);
        inner.builtins.delete(id);
    }

    (inner.rebuildProviders as () => void).call(runtime);

    for (const id of Object.keys(PI_ONLY_PROVIDERS)) {
        if (runtime.getProvider(id) !== undefined) {
            throw new Error(`Pi Pocket could not take ${id} out of Pi's model runtime`);
        }
    }

    return runtime;
}

/** Pi's model runtime as `ModelRuntime.create()` makes it, without the Pi-only providers from its first refresh on. */
export async function createModelRuntime(): Promise<ModelRuntime> {
    const runtime = withoutPiOnlyProviders(await ModelRuntime.create({ refreshOnCreate: false }));

    // What `create()` does with no options: a refresh with no network.
    await runtime.refresh({ allowNetwork: false });

    return runtime;
}
