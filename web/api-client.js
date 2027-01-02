// Calls to the server's API (`api`), and the errors they throw. `store.js` re-exports `api`.

/** The account in this tab changed (`reloadAccount` in `store.js`): no request goes out until the page loads again. */
export let changingAccount = false;

/** Refuse every request from now on: the page is about to load again for another account. */
export function stopRequests() {
    changingAccount = true;
}

export class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

export const NETWORK_ERROR_MESSAGE =
    "Cannot reach the server — check your connection and try again.";

/** Whether a thrown error is a raw browser network failure rather than an API or abort error. */
export function isNetworkError(error) {
    if (error?.name === "AbortError") {
        return false;
    }

    return /^(Failed to fetch|Load failed|NetworkError)/i.test(error?.message ?? "");
}

/**
 * Call the server's API: a GET without `body`, a POST with one, or `options.method`; `options.signal` stops it, and
 * `options.keepalive` lets it finish after the page goes. `options.moduleLoad`: which load of its module a page of an
 * extension is from.
 */
export async function api(path, body, options = {}) {
    if (changingAccount) {
        throw new ApiError(401, "The account changed. Reload Pi Pocket.");
    }

    const init = {
        method: body === undefined && !options.method ? "GET" : (options.method ?? "POST"),
        headers: {
            "X-Pocket": "1",
            ...(options.moduleLoad ? { "X-Pocket-Module-Load": options.moduleLoad } : {}),
        },
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.keepalive ? { keepalive: true } : {}),
    };

    if (body !== undefined) {
        if (body instanceof Blob) {
            init.body = body;
            init.headers["content-type"] = body.type || "application/octet-stream";
        } else {
            init.body = JSON.stringify(body);
            init.headers["content-type"] = "application/json";
        }
    }

    let response;

    try {
        response = await fetch(`/api/${path}`, init);
    } catch (error) {
        if (isNetworkError(error)) {
            throw new ApiError(0, NETWORK_ERROR_MESSAGE);
        }

        throw error;
    }

    const text = await response.text();
    let data;

    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        const looksHtml = /^\s*<(?:!doctype|html)\b/i.test(text);

        data = {
            error: looksHtml
                ? response.status === 524 || response.status === 504
                    ? `Request timed out (HTTP ${response.status}). The server may still be finishing in the background.`
                    : `Proxy or server error (HTTP ${response.status}).`
                : text,
        };
    }

    if (!response.ok) {
        throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`);
    }

    return data;
}
