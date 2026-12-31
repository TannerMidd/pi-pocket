/**
 * Track 5 seam: the Knots API (`api/knots.ts`) behind `web.knots` and `host.knots`. `app.ts` calls `createKnots` once at
 * start only while the `universalKnots` depth flag is on. Day 0 stub: owned by Track 5.
 */
import type { KnotsApi } from "./api/knots.ts";
import type { PocketApp } from "./app.ts";
import { notImplemented } from "./depth-flags.ts";

/** The app's knots (`app.depth.knots`). Track 5 adds members. */
export interface Knots {
    /** For `host.knots`, and the base of each module's `web.knots`. */
    readonly api: KnotsApi;
    /** The server stops. */
    close(): Promise<void>;
}

const missing = (what: string) => () => Promise.reject(notImplemented(`knots.${what}`));

/** Once, when the app opens, with `universalKnots` on. Register loader and npm hooks here. */
export function createKnots(_app: PocketApp): Knots {
    return {
        api: Object.freeze({
            query: missing("query"),
            get: missing("get"),
            create: missing("create"),
            invoke: missing("invoke"),
            move: missing("move"),
            archive: missing("archive"),
            remove: missing("remove"),
            setGrant: missing("setGrant"),
        }),
        close: async () => {},
    };
}
