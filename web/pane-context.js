// Only the host names a session document this way. The name is a place, not proof of access:
// the document signs in and acquires its own session exactly as another browser tab does.
export const panePrefix = "pocket-session-";
export const inPane =
    typeof window !== "undefined" &&
    window !== window.top &&
    window.parent === window.top &&
    window.name?.startsWith(panePrefix);

// The browser's history is shared across a window and all its frames. A sheet closing in one
// must never back out of a different session. Reuse back.js's ordering and layer semantics,
// keeping only the current address on the browser's stack. No credentials or conversation data.
export function paneHistory(browser) {
    const entries = [];
    let at = -1;

    function replaceState(state, title, path) {
        browser.replaceState(state, title, path);
        at = Math.max(0, at);
        entries[at] = { state: browser.state, path: location.href };
    }

    function go(delta) {
        const next = entries[at + delta];

        if (next) {
            at += delta;
            browser.replaceState(next.state, "", next.path);
            queueMicrotask(() =>
                dispatchEvent(new window.PopStateEvent("popstate", { state: next.state })),
            );
        }
    }

    return {
        get length() {
            return entries.length;
        },
        get state() {
            return entries[at]?.state ?? null;
        },
        pushState(state, title, path) {
            entries.length = ++at;
            replaceState(state, title, path);
        },
        replaceState,
        go,
        back: () => go(-1),
    };
}
