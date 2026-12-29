/** Public classifier inputs, selection, and deadlines. Credentials and execution stay on the host. */
import type { ClassifyRequest } from "pi-pocket";
export type { ClassifyRequest };

/**
 * The classifier a module uses: its own "Classify model" setting when that is set, else the owner's choice in
 * Providers. Undefined when neither is: the module does nothing then, as when the classifier is down.
 */
export function classifierFor(
    host: { classifierModel?: () => string | undefined },
    own: unknown,
): string | undefined {
    if (typeof own === "string" && own.trim() !== "") {
        return own.trim();
    }

    // A module reloads into a running server before its host changes: until a restart, no shared choice.
    return (
        (typeof host.classifierModel === "function" ? host.classifierModel() : undefined) ||
        undefined
    );
}

/** The text a module sends to a classifier is cut to this many characters: an outsider's text has no other bound. */
export const MAX_CLASSIFY_TEXT = 6_000;

/** `text` cut to `max` characters, with a mark where it was cut. */
export function capText(text: string, max = MAX_CLASSIFY_TEXT): string {
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Run one call with a deadline: its value, or undefined when it failed or ran out of time, so the caller goes on. */
export async function withDeadline<T>(
    run: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number,
): Promise<T | undefined> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;

    try {
        return await Promise.race([
            run(controller.signal),
            new Promise<undefined>((resolve) => {
                timer = setTimeout(() => {
                    controller.abort();
                    resolve(undefined);
                }, timeoutMs);
            }),
        ]);
    } catch {
        return undefined;
    } finally {
        clearTimeout(timer);
    }
}
