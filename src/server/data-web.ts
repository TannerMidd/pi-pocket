/**
 * Track A1 seam: `web.data`, the beta 5 data API (`api/data.ts`, design §2.1). `extension-web.ts` calls `webData` for
 * each module version as it loads, and `/api/data/*` goes to `http/data-routes.ts`. Day 0 stub: no engine yet, so
 * `createDataService` gives none, and each member refuses with `feature_unavailable`. A module that calls
 * `web.data.table` while it loads then does not load, with that error (§2.6): there is no fallback to another path.
 */
import type { WebData } from "./api/data.ts";
import { FeatureUnavailable } from "./errors.ts";
import type { DepthWebPart } from "./extension-web.ts";

/** The app's data engine: 1 for each app, made as it opens, closed after the modules' cleanups. */
export interface DataService {
    close(): Promise<void>;
}

/** The app's data engine. Day 0: none. */
export function createDataService(_app: unknown): DataService | undefined {
    return undefined;
}

/** `web.data` of 1 module version. `data`: the app's engine, undefined until Track A1 lands it. */
export function webData(_seam: DepthWebPart, _data: DataService | undefined): WebData {
    const unavailable = (member: string) => new FeatureUnavailable(`web.data.${member}`);

    return Object.freeze({
        table: () => {
            throw unavailable("table");
        },
        transaction: () => Promise.reject(unavailable("transaction")),
        job: () => Promise.reject(unavailable("job")),
        onReady: () => {
            throw unavailable("onReady");
        },
    });
}
