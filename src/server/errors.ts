/** Errors the server reports to clients, and helpers for checking what clients send. */
export { describe } from "./api/errors.ts";

/** An error with the HTTP status the client gets. Anything else becomes a 500. */
export class HttpError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

/**
 * A refusal that no retry can change: the host executor of an owned store's Durable op refuses the op itself (a row that
 * is gone, a knot of another module), so the intent goes to quarantine (`owned-store-intents.ts`). Any other error of an
 * executor, a 4xx too, keeps the intent waiting in order.
 */
export class RefusedForGood extends HttpError {
    readonly permanent = true;
}

/** The code of a `FeatureUnavailable` error, in its message and in the JSON body of an API answer. */
export const FEATURE_UNAVAILABLE = "feature_unavailable";

/**
 * A feature that this Pi Pocket cannot give here (beta 5 design §2.6): not landed yet, or not on this platform (a native
 * addon with no prebuild, say). A module that needs it does not load, with this error; there is no silent fallback to
 * another tier or path. 501 for a route.
 */
export class FeatureUnavailable extends HttpError {
    readonly code = FEATURE_UNAVAILABLE;
    /** What is missing, such as `web.data` or `pocket.data.watch`. */
    readonly feature: string;

    constructor(feature: string, reason = "it is not available in this Pi Pocket yet") {
        super(501, `${FEATURE_UNAVAILABLE}: ${feature}: ${reason}.`);
        this.feature = feature;
    }
}

/** A refusal whose fix is the agent's: choose a model from the owner's list that suits the work. */
export class ChooseModelError extends HttpError {
    readonly choose = true;
}

/** A request field that must be text when present: a wrong type is a 400 for the client, not a TypeError and a 500. */
export function optionalText(value: unknown, name: string): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "string") {
        throw new HttpError(400, `${name} must be text`);
    }

    return value;
}

export function optionalFlag(value: unknown, name: string): boolean | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    if (typeof value !== "boolean") {
        throw new HttpError(400, `${name} must be true or false`);
    }

    return value;
}
