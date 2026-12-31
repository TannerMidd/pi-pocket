/**
 * Track 4 seam: machine-built dependencies (`api/dep-builder.ts`). `app.ts` calls `createDepBuilder` once at start only
 * while the `depBuilder` depth flag is on; the builder registers its npm and loader hooks there (`npm-hooks.ts`,
 * `loader-hooks.ts`). Day 0 stub: owned by Track 4.
 */
import type { PocketApp } from "./app.ts";

/** The app's dependency builder (`app.depth.depBuilder`). Track 4 adds members. */
export interface DepBuilder {
    /** The server stops: end running builds. */
    close(): Promise<void>;
}

export function createDepBuilder(_app: PocketApp): DepBuilder {
    return { close: async () => {} };
}
