// Only the tab that tapped Turn on, or sent the message, receives the server's choice. Never choose from the list
// of installed modules itself: every tab gets that list. Follow a single request only until its exact version loads.
import { browserModuleState } from "./extension-ui.js";
import { changeLayoutItem, chooseModuleViews } from "./layout-choices.js";
import { safeMode } from "./safe-mode.js";
import { api, attempt, dismiss, notify, onCustomization, store } from "./store.js";
import { choosePersonalTheme } from "./theme.js";

const ownerHere = ({ personId }) =>
    !safeMode() && store.state.me?.role === "owner" && store.state.me.id === personId;
const here = (hint) =>
    ownerHere(hint) &&
    hint.conversationId != null &&
    store.state.conversationId === hint.conversationId;

/** Undefined waits for a server list or browser import. Null means that this version went away. */
function ready(hint, seen) {
    if (!here(hint)) {
        return null;
    }

    if (hint.kind === "layout") {
        return hint;
    }

    if (hint.kind === "theme") {
        const theme = store.state.themeList?.find((each) => each.id === hint.id);

        if (!theme) {
            return undefined;
        }

        return theme.usable && !theme.problem && (theme.rev ?? null) === hint.rev ? theme : null;
    }

    if (hint.error || hint.url === null) {
        return hint;
    }

    const entry = store.state.server?.ui?.find((each) => each.module === hint.module);

    if (!entry) {
        return seen ? null : undefined;
    }

    if (entry.url !== hint.url) {
        return null;
    }

    const loaded = browserModuleState(hint.module, hint.url);

    if (loaded?.status === "failed") {
        return { error: loaded.error };
    }

    return loaded?.status === "ready" ? entry : undefined;
}

function waitForChoice(hint) {
    return new Promise((resolve) => {
        let seen = false;

        const finish = (result) => {
            stop();
            clearTimeout(timer);
            resolve(result);
        };

        const check = () => {
            const result = ready(hint, seen);

            if (result !== undefined) {
                finish(result);
            } else if (store.state.server?.ui?.some((each) => each.module === hint.module)) {
                seen = true;
            }
        };

        const stop = store.subscribe(check);
        const timer = setTimeout(
            () => finish({ error: "It did not load in this browser." }),
            15000,
        );

        check();
    });
}

// A new choice of the same kind retires the earlier notice, even if it chose the very same views again.
const latest = { extension: null, theme: null, layout: null };

/** The approval response and the targeted live event take the same path. Neither opens a sheet nor changes route. */
export async function applyCustomization(hint) {
    if (!hint || !Object.hasOwn(latest, hint.kind) || ready(hint, false) === null) {
        return;
    }

    const previous = latest[hint.kind];
    const request = {};
    const current = () => latest[hint.kind] === request && ownerHere(hint);

    latest[hint.kind] = request;

    if (previous?.notice !== undefined) {
        dismiss(previous.notice);
    }

    const target = await waitForChoice(hint);

    if (!target || !current() || !here(hint) || (!target.error && !ready(hint, true))) {
        return;
    }

    let error = target.error;
    let message = `${hint.title} is on.`;
    let undo;

    if (hint.kind === "layout") {
        undo = changeLayoutItem(hint);
        message = undo ? hint.title : "Layout unchanged.";
    } else if (hint.kind === "theme" && !error) {
        const choice = choosePersonalTheme(target);

        if (!choice) {
            return;
        }

        const loaded = await choice.loaded;

        if (!current()) {
            return;
        }

        if (loaded === false) {
            choice.undo();
            error = "The stylesheet did not load.";
        } else {
            undo = choice.undo;
        }
    } else if (hint.kind === "extension") {
        const restore = !error && hint.url !== null ? chooseModuleViews(hint.module) : null;
        const disable = hint.turnedOn && hint.undo;

        if (restore || disable) {
            undo = async () => {
                const fresh = !restore || restore();

                if (fresh && disable) {
                    // The server refuses a stale Undo, including a manual off and on of this same version.
                    await api(`extensions/${encodeURIComponent(hint.file)}`, {
                        enabled: false,
                        undo: hint.undo,
                    });
                }
            };
        }
    }

    request.notice = notify(
        error ? "error" : "info",
        error ? `${hint.title}: ${error}` : message,
        undo ? () => current() && attempt(undo) : undefined,
        undo ? "Undo" : undefined,
    );
}

onCustomization((hint) => attempt(() => applyCustomization(hint)));
