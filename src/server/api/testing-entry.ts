/**
 * `pi-pocket/testing`, the test kit of beta 5 (design §2.10): `testWeb()` with in-memory data of both tiers, knots with
 * roles and places, and a fake agent `ctx` with declared reads; `startTestServer()` with a scripted model; and
 * `mapSource(url, folder)` for builds. Track F owns it. Day 0 stub: each function throws `feature_unavailable`.
 */
import { FeatureUnavailable } from "../errors.ts";

/** A module's `web` and `host` for a test, with no server. */
export function testWeb(_options?: Readonly<Record<string, unknown>>): never {
    throw new FeatureUnavailable("pi-pocket/testing testWeb");
}

/** A throwaway Pi Pocket server on a temporary data folder, with a scripted model. */
export function startTestServer(_options?: Readonly<Record<string, unknown>>): Promise<never> {
    return Promise.reject(new FeatureUnavailable("pi-pocket/testing startTestServer"));
}

/** Build sources from a local folder instead of `url` (a git or npm source). */
export function mapSource(_url: string, _folder: string): never {
    throw new FeatureUnavailable("pi-pocket/testing mapSource");
}
