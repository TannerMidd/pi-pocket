// Only the tab that tapped Turn on, or sent the message, receives the server's choice. Never choose from the list
// of installed modules itself: every tab gets that list. Follow a single request only until its exact version loads.
import {
    browserModuleCheck,
    browserModuleState,
    checkCandidate,
    importedIn,
    onPromotion,
    STARTUP_MS,
} from "./extension-ui.js";
import { pageVisible } from "./host.js";
import { changeLayoutItem, chooseModuleViews } from "./layout-choices.js";
import { contributionId } from "./points.js";
import { safeMode } from "./safe-mode.js";
import { api, attempt, dismiss, navigate, notify, onCustomization, store } from "./store.js";
import { choosePersonalTheme } from "./theme.js";
import { chooseAppLook } from "./view-choices.js";
import { checkView } from "./views.js";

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

    if (hint.kind === "layout" || hint.kind === "extension_disabled") {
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

    if (entry.url !== hint.url || (hint.edit && entry.edit?.revision !== hint.edit.revision)) {
        // An edit replaces an existing URL. The approval reply can beat the matching hello.
        return (hint.edit || hint.npmUndo) && !seen ? undefined : null;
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
            } else if (
                store.state.server?.ui?.some(
                    (each) => each.module === hint.module && each.url === hint.url,
                )
            ) {
                seen = true;
            }
        };

        const stop = store.subscribe(check);
        const timer = setTimeout(
            () =>
                finish(
                    (hint.edit || hint.npmUndo) && !seen
                        ? null
                        : { error: "It did not load in this browser." },
                ),
            15000,
        );

        check();
    });
}

/** Only this connection received the nonce. No URL, error, view name or tab id travels back. */
function receipt(hint, outcome) {
    const { me } = store.state;

    if (
        hint?.kind === "extension" &&
        hint.nonce &&
        hint.proveView &&
        me?.role === "owner" &&
        !me.sessions &&
        me.id === hint.personId
    ) {
        api(`extensions/${encodeURIComponent(hint.file)}/browser`, {
            nonce: hint.nonce,
            outcome,
        }).catch(() => {});
    }
}

/** One short check across the choice and its commit, not an inventory or a listener for later visits. */
function checkChoice(hint, current) {
    if (document.visibilityState !== "visible") {
        receipt(hint, "not_shown");

        return;
    }

    const check = checkView(contributionId(hint.module, hint.proveView));
    const { streamId } = store.state;

    const finish = (afterFrame) => {
        clearTimeout(timer);
        cancelAnimationFrame(frame);
        const outcome = check.finish(afterFrame && document.visibilityState === "visible");

        if (store.state.streamId === streamId) {
            receipt(hint, current() && ready(hint, true)?.reports ? outcome : "not_applied");
        }
    };

    // A hidden tab may get no frame. A timer alone cannot confirm a mount.
    const timer = setTimeout(() => finish(false), 500);
    let frame = requestAnimationFrame(() => {
        check.seal();
        frame = requestAnimationFrame(() => finish(true));
    });
}

/** A staged mount counts only on the prepared record, now public. A cold load at the same URL is not proof. */
function stagedCheck(hint, current) {
    const { module, stagedProof } = hint;
    const url = hint.entry?.url ?? hint.url;
    const proof = { ...hint, kind: "extension", url, ...stagedProof };
    const until = performance.now() + stagedProof.waitMs;
    const valid = () =>
        performance.now() < until &&
        current() &&
        here(hint) &&
        ready(proof, true)?.reports &&
        importedIn(url, stagedProof.boot) &&
        browserModuleCheck(module, url, true) === "ready";

    const observe = () => {
        // An optional observation must not interrupt promotion of the rest of the list or a first choice.
        try {
            if (valid()) {
                checkChoice(proof, valid);

                return;
            }
        } catch {
            // No usable record for a proof.
        }

        receipt(proof, "not_applied");
    };

    if (hint.kind === "extension") {
        // A first activation: the tab with the owner's tap is about to choose its views.
        observe();
    } else if (!onPromotion(module, url, observe)) {
        // The list beat the live question, or this tab lost the trial. Do not count an old mount or try later.
        receipt(proof, "not_applied");
    }
}

/**
 * The server asks how this tab stands with a drop-in that runs. Only a look and 1 answer: no choice, notice, or Undo
 * changes, and nothing here waits for a version to come.
 */
function answerCheck(hint) {
    const { me } = store.state;

    // Another person's tab, or one invited to a session, has nothing to say.
    if (me?.role !== "owner" || me.sessions || me.id !== hint.personId) {
        return;
    }

    let outcome = "not_applied";

    if (here(hint)) {
        const entry = store.state.server?.ui?.find((each) => each.module === hint.module);

        if (entry && entry.url !== hint.url) {
            outcome = "wrong_url";
        } else if (!entry?.reports || document.visibilityState !== "visible") {
            outcome = "not_ready";
        } else {
            outcome = browserModuleCheck(hint.module, hint.url);

            // A page from before a restart stays open. Nobody can say then that its files are the ones there are now.
            if (outcome === "ready" && !importedIn(hint.url, hint.boot)) {
                outcome = "unknown";
            }
        }
    }

    api(`extensions/${encodeURIComponent(hint.file)}/browser`, {
        nonce: hint.nonce,
        outcome,
    }).catch(() => {});
}

/** The last staged version that this tab tried of each module: a newer one, leaving, or the server ends it. */
const candidates = new Map();

/**
 * The server has a staged version of a drop-in that is not live, and asks this tab to set its browser module up apart
 * from the one that runs (`checkCandidate`). Once the version is live, the server asks again whether it started. No
 * choice, notice, or Undo changes.
 */
async function tryCandidate(hint) {
    const { me, streamId } = store.state;
    const { entry } = hint;

    if (me?.role !== "owner" || me.sessions || me.id !== hint.personId) {
        return;
    }

    const listed = () => store.state.server?.ui?.find((each) => each.module === hint.module)?.url;
    // The second question is about the version that this very page tried, from the same run of the server.
    const known = () =>
        here(hint) && store.state.streamId === streamId && store.state.server?.boot === hint.boot;
    let outcome = "not_applied";
    let detail;

    if (known() && hint.live) {
        if (hint.stagedProof) {
            const previous = latest.extension;

            stagedCheck(hint, () => known() && latest.extension === previous);
        }

        outcome = await startedHere(entry, known);
    } else if (known() && (listed() ?? null) === hint.replaces) {
        candidates.get(hint.module)?.mine.abort();

        const mine = new AbortController();
        // The server waits no longer than this. Nothing starts after it.
        const waitMs = Math.min(Math.max(Number(hint.waitMs) || 0, 0), STARTUP_MS);
        const stop = store.subscribe(() => {
            const url = listed() ?? null;

            if (known() && url === entry.url) {
                // Live: from here it is a version like any other.
                end();
            } else if (!known() || url !== hint.replaces) {
                mine.abort();
            }
        });
        let timer = setTimeout(() => mine.abort(), waitMs);

        const end = () => {
            stop();
            clearTimeout(timer);

            if (candidates.get(hint.module)?.mine === mine) {
                candidates.delete(hint.module);
            }
        };

        mine.signal.addEventListener("abort", end, { once: true });
        candidates.set(hint.module, { mine, url: entry.url });
        ({ outcome, detail } = await checkCandidate(entry, {
            replaces: hint.replaces,
            signal: mine.signal,
            within: waitMs * 0.8,
        }));

        if (mine.signal.aborted || !known()) {
            mine.abort();
            outcome = "not_applied";
            detail = undefined;
        } else if (outcome === "prepared") {
            clearTimeout(timer);
            timer = setTimeout(() => mine.abort(), STARTUP_MS);
        } else {
            end();
        }
    }

    api(`extensions/${encodeURIComponent(hint.file)}/browser`, {
        nonce: hint.nonce,
        outcome,
        ...(detail && { detail }),
    }).catch(() => {});
}

/** The server does not put a version live that this tab set up: it goes. */
function dropCandidate({ module, url }) {
    const tried = candidates.get(module);

    if (tried?.url === url) {
        tried.mine.abort();
    }
}

/** `started` or `failed`, once this tab has a word for that exact version. */
function startedHere({ module, url }, known) {
    return new Promise((resolve) => {
        const check = () => {
            const loaded = browserModuleState(module, url);

            if (!known()) {
                finish("not_applied");
            } else if (loaded?.timedOut) {
                finish("unknown");
            } else if (loaded?.status === "ready") {
                finish("started");
            } else if (loaded?.status === "failed") {
                finish("failed");
            }
        };

        const finish = (outcome) => {
            stop();
            clearTimeout(timer);
            resolve(outcome);
        };

        const stop = store.subscribe(check);
        const timer = setTimeout(() => finish("unknown"), STARTUP_MS);

        check();
    });
}

// A new choice of the same kind retires the earlier notice, even if it chose the very same views again.
const latest = { extension: null, theme: null, layout: null, app: null };

/**
 * 1 change of a whole app (design §2.4): 1 notice, and its look only when the owner chose it on the card, only in this
 * tab, after the trial. Undo takes the whole change back, and puts the earlier view choices back. One that loses store
 * writes (`restoresStore`) asks first, with a card in the session of the change: `app_undone` says how it ended.
 */
async function applyApp(hint) {
    if (!here(hint) || !Array.isArray(hint.members)) {
        return;
    }

    const previous = latest.app;
    const request = {};
    const current = () => latest.app === request && ownerHere(hint);

    latest.app = request;

    if (previous?.notice !== undefined) {
        dismiss(previous.notice);
    }

    const parts = hint.members.filter((member) => member.url !== null);
    const targets = await Promise.all(
        parts.map((member) =>
            waitForChoice({ ...hint, kind: "extension", file: member.file, ...member }),
        ),
    );

    if (!current()) {
        return;
    }

    const error = targets.find((target) => !target || target.error)?.error;
    // The app's look in this tab (`view-choices.js`): its views, screens, editor, tool cards and preset.
    const restore =
        hint.look && !error ? chooseAppLook(parts.map((member) => member.module)) : null;
    const takes =
        hint.undo === undefined
            ? "This change has no Undo."
            : hint.restoresStore
              ? "Undo asks first: it takes the whole change back, and puts its owned store back to its snapshot from before this change: store writes saved since then are lost."
              : "Undo takes the whole change back, not data.";
    const message = `${hint.title} ${hint.turnedOn ? "is on" : "changed"}.${hint.look ? "" : " Your views did not change."} ${takes}`;

    request.undo = hint.undo;
    request.restore = restore;

    // A change with no Undo (a held save that loaded with no version before it) offers none.
    request.notice =
        hint.undo === undefined
            ? notify(error ? "error" : "info", error ? `${hint.title}: ${error}` : message)
            : notify(
                  error ? "error" : "info",
                  error ? `${hint.title}: ${error}` : message,
                  () => {
                      request.undone = true;

                      return current() && attempt(() => askUndo(hint, hint.undo, restore));
                  },
                  "Undo",
              );
}

/**
 * The notice's Undo of an app change or an update. One that loses store writes only asks here: its card waits in the
 * session of the change, and `endUndo` hears how it ended.
 */
async function askUndo(hint, token, restore) {
    const { asks } = await api(`extensions/${encodeURIComponent(hint.file)}`, { npmUndo: token });

    if (!asks) {
        restore?.();
    } else if (store.state.conversationId !== hint.conversationId) {
        navigate(hint.conversationId);
    }
}

/** Such an Undo ended after its card, or Pi did it: the notice that offers it goes, and the earlier look comes back. */
function endUndo(hint) {
    const kind = ["app", "extension"].find((each) => latest[each]?.undo === hint.undo);

    if (!ownerHere(hint) || !kind) {
        return;
    }

    if (hint.error) {
        notify("error", hint.error);

        return;
    }

    const request = latest[kind];

    latest[kind] = null;
    dismiss(request.notice);
    request.restore?.();
}

/** The approval response and the targeted live event take the same path. Neither opens a sheet nor changes route. */
export async function applyCustomization(hint) {
    if (hint?.kind === "extension_ready") {
        // A reconnect or a backgrounded phone can leave an apparently open stream. This question
        // runs no code. Only the visible, current session can start the one private trial.
        const { me, streamId, connection, conversationId } = store.state;

        if (
            me?.role === "owner" &&
            !me.sessions &&
            me.id === hint.personId &&
            conversationId === hint.conversationId &&
            connection === "open" &&
            pageVisible()
        ) {
            await api("customization-ready", {
                nonce: hint.nonce,
                connection: streamId,
                safeMode: safeMode(),
            }).catch(() => {});
        }

        return;
    }

    if (hint?.kind === "extension_check") {
        answerCheck(hint);

        return;
    }

    if (hint?.kind === "extension_candidate") {
        await tryCandidate(hint);

        return;
    }

    if (hint?.kind === "extension_candidate_end") {
        dropCandidate(hint);

        return;
    }

    if (hint?.kind === "app") {
        await applyApp(hint);

        return;
    }

    if (hint?.kind === "app_undone") {
        endUndo(hint);

        return;
    }

    if (hint?.kind === "extension_update") {
        hint = { ...hint, kind: "extension" };
    }

    const kind = hint?.kind === "extension_disabled" ? "extension" : hint?.kind;

    if (!hint || !Object.hasOwn(latest, kind) || ready(hint, false) === null) {
        receipt(hint, "not_applied");

        return;
    }

    // An already running module can still be listed at the old URL. Wait for a matching
    // revision before retiring a current notice: a late reply cannot steal a newer Undo.
    const replacing = hint.edit || hint.npmUndo;
    const edit = replacing && (await waitForChoice(hint));

    if (replacing && (!edit || ready(hint, true) === null)) {
        receipt(hint, "not_applied");

        return;
    }

    const previous = latest[kind];
    const request = {};
    const current = () => latest[kind] === request && ownerHere(hint);

    latest[kind] = request;

    if (previous?.notice !== undefined) {
        dismiss(previous.notice);
    }

    const target = edit || (await waitForChoice(hint));

    if (!target || !current() || !here(hint) || (!target.error && !ready(hint, true))) {
        receipt(hint, "not_applied");

        return;
    }

    let error = target.error;
    let message = `${hint.title} is on.`;
    let undo;

    if (hint.kind === "extension" && hint.stagedProof && !store.state.me.sessions) {
        stagedCheck(hint, () => current() && !request.undone);
    } else if (
        hint.kind === "extension" &&
        hint.nonce &&
        hint.proveView &&
        !store.state.me.sessions
    ) {
        if (target.reports && !error) {
            checkChoice(hint, () => current() && !request.undone);
        } else {
            receipt(hint, "not_applied");
        }
    }

    if (hint.kind === "extension_disabled") {
        message = hint.title;
        undo = () =>
            api("extensions/" + encodeURIComponent(hint.file), {
                disableUndo: hint.undo,
                connection: store.state.streamId,
            });
    } else if (hint.kind === "layout") {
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
    } else if (hint.kind === "extension" && hint.npmUndo) {
        // Leave existing choices alone on an enabled update. Restore first-use choices only after success.
        const restore =
            hint.turnedOn && !error && hint.url !== null ? chooseModuleViews(hint.module) : null;

        // Only a change that migrated an owned store rewinds data (none while owned stores are off).
        message = hint.restoresStore
            ? `${hint.title} updated. Undo asks first: it restores files, and puts its owned store back to its snapshot from before this update: store writes saved since then are lost.`
            : `${hint.title} updated. Undo restores files, not data.`;

        if (hint.turnedOn) {
            message += " Undo also turns it off.";

            if (hint.dependents?.length) {
                message += ` These extensions may stop working: ${hint.dependents.join(", ")}.`;
            }
        }

        request.undo = hint.npmUndo;
        request.restore = restore;

        undo = () => askUndo(hint, hint.npmUndo, restore);
    } else if (hint.kind === "extension" && hint.edit) {
        // The installed module changed in place. Do not enable or select its other views.
        message = `${hint.title} changed.`;
        undo = () =>
            api(`extensions/${encodeURIComponent(hint.file)}`, {
                edit: "undo",
                revision: hint.edit.revision,
            });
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
        undo
            ? () => {
                  request.undone = true;

                  return current() && attempt(undo);
              }
            : undefined,
        undo ? "Undo" : undefined,
    );
}

onCustomization((hint) => attempt(() => applyCustomization(hint)));
