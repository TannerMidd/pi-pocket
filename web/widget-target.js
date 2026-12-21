// A saved widget has an identity outside its panel's session. Only a pinned version has a number here.
import { replaceAddress } from "./back.js";
import { parseWidgetVersion, validWidget } from "./panel-layout.js";
import { closePeople, navigate, notify, store } from "./store.js";

export function openWidget(id, version = null) {
    if (!validWidget(id, version)) {
        notify("error", "This widget link is invalid.");

        return;
    }

    if (store.state.family || store.state.missing) {
        navigate(null);
    }

    closePeople();
    store.set({
        widgetPanel: { id, version },
        browserOpen: false,
        filesOpen: false,
        extPanel: null,
        page: null,
        board: false,
        boardAgents: null,
        sheet: null,
        launcher: false,
        drawer: false,
    });
}

export function closeWidget() {
    if (document.documentElement.dataset.focus === "extension-panel") {
        document.documentElement.dataset.focus = "pane";
    }

    store.set({ widgetPanel: null });
}

export function widgetLink(id, version) {
    const url = new URL("/", location.origin);

    url.searchParams.set("widget", id);

    if (version !== null) {
        url.searchParams.set("version", version);
    }

    return url.href;
}

// Wait past the initial layout restore. A stale session link must not silently target a different session.
export function launchWidget() {
    const params = new URLSearchParams(location.search);
    const id = params.get("widget");

    if (id === null) {
        return;
    }

    const versionText = params.get("version");
    const version = versionText === null ? null : parseWidgetVersion(versionText);
    const session = params.has("session") ? Number(params.get("session")) : null;
    const path = location.href;
    const stop = store.subscribe((state) => {
        if (location.href !== path) {
            stop();
        } else if (state.me && state.connection === "open") {
            stop();
            replaceAddress(location.pathname);

            if (
                !validWidget(id, version) ||
                (session !== null && (!Number.isSafeInteger(session) || session <= 0))
            ) {
                notify("error", "This widget link is invalid.");

                return;
            }

            if (session !== null) {
                navigate(session, { replace: true });
            }

            openWidget(id, version);
        }
    });
}
