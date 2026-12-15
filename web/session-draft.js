// The list and launcher show the shape of a local draft, never its words or filenames.
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import {
    expandPastes,
    saveAttached,
    savePastes,
    savePieces,
    saveStrips,
} from "./composer-drafts.js";
import { draftChanged, draftListeners, drafts } from "./composer-state.js";
import { personStorage } from "./person-storage.js";
import { canSteer, notify, store, worktreeReleasedOf } from "./store.js";
import { copyText, html } from "./ui.js";

function summary(id, untitled, person) {
    const get = (part) => personStorage.get(`${part}.${id}`, person);
    const text = get("draft")?.trim();

    if (text) {
        if (!untitled || text.length > 500) {
            return "Draft";
        }

        if (text.includes("[Pasted text #")) {
            return "Draft · paste";
        }

        return text.split(/\s+/).length;
    }

    for (const [key, kind] of [
        ["attached", "file"],
        ["quoteStrips", "quote"],
    ]) {
        try {
            const list = JSON.parse(get(key) ?? "null");

            if (Array.isArray(list) && list.length) {
                return untitled ? `Draft · ${kind}` : "Draft";
            }
        } catch {
            // Ignore a damaged attachment or quote list, as the composer does.
        }
    }

    return "";
}

const watchers = new WeakMap();
let observer;
let signedOut = false;

function stop() {
    signedOut = true;
    draftChanged();
}

addEventListener("pocket:signedOut", stop);
addEventListener("storage", ({ key }) => {
    if (key === "pocket.signedOut") {
        stop();
    } else if (key === null) {
        draftChanged();
    } else {
        const match = /:(?:draft|pastes|attached|quoteStrips)\.(\d+)$/.exec(key);

        if (match) {
            draftChanged(Number(match[1]));
        }
    }
});

/** Only visible titles read their own keys. Changes in a box do not redraw the whole session list. */
export function DraftLabel({
    session,
    labelId,
    released = Boolean(worktreeReleasedOf(session.id)),
}) {
    const ref = useRef(null);
    const [label, setLabel] = useState("");
    const { id } = session;
    const untitled = session.title == null;
    const person = !released && canSteer() && store.state.me?.id;

    useLayoutEffect(() => {
        if (!person || signedOut) {
            setLabel("");

            return;
        }

        let timer;
        const title = ref.current.parentElement;

        const refresh = () => {
            const allowed = !signedOut && canSteer() && store.state.me?.id === person;

            setLabel(allowed ? summary(id, untitled, person) : "");
        };

        const changed = (target) => {
            if (target === id || target === undefined) {
                clearTimeout(timer);

                if (signedOut) {
                    setLabel("");
                } else {
                    timer = setTimeout(refresh, 180);
                }
            }
        };

        const leave = () => {
            clearTimeout(timer);
            draftListeners.delete(changed);
        };

        observer ??= new IntersectionObserver((entries) => {
            for (const entry of entries) {
                watchers.get(entry.target)?.(entry.isIntersecting);
            }
        });
        watchers.set(title, (visible) => {
            if (visible) {
                draftListeners.add(changed);
                refresh();
            } else {
                leave();
                setLabel("");
            }
        });
        observer.observe(title);

        return () => {
            observer.unobserve(title);
            watchers.delete(title);
            leave();
        };
    }, [id, person, untitled]);

    const shown = person && !signedOut ? label : "";
    const counted = typeof shown === "number";
    const hint = counted ? `Draft · ${shown} ${shown === 1 ? "word" : "words"}` : shown;

    return html`<span
        ref=${ref}
        id=${labelId}
        class="session-draft"
        data-counted=${counted || undefined}
        aria-hidden="true"
    >${hint}</span>`;
}

/** A deliberate look at a short first message, only while its session menu is in front. */
export function DraftPreview({ session, menu }) {
    const { id } = session;
    const { me, sheet, conversationId, sessions } = store.state;
    const snippet = useRef(null);
    const allowed = (state) =>
        !signedOut &&
        me &&
        state.me === me &&
        canSteer() &&
        (!me.sessions || me.sessions.includes(id)) &&
        state.connection === "open" &&
        !state.auth &&
        !state.launcher &&
        sheet?.type === "session" &&
        sheet.id === id &&
        state.sheet === sheet &&
        state.conversationId === conversationId &&
        (state.sessions === sessions || state.sessions.includes(session));

    const read = () => {
        const text = personStorage.get(`draft.${id}`, me.id)?.trim();

        return text && text.length <= 500 && !text.includes("[Pasted text #") ? text : "";
    };

    const [mode, setMode] = useState(() => (allowed(store.state) && read() ? "ready" : null));
    const shown = mode === "shown";

    useLayoutEffect(() => {
        if (!mode) {
            return;
        }

        // Clear immediately, even during the sheet's exit animation. Never keep words in state.
        const node = snippet.current;

        const hide = (next) => {
            node.textContent = "";
            setMode(next);
        };

        const changed = (target) => {
            if (target === id || target === undefined) {
                hide(null);
            }
        };

        const stop = store.subscribe((state) => {
            if (!allowed(state)) {
                hide(null);
            }
        });
        const controller = new AbortController();
        const { signal } = controller;
        let timer;

        draftListeners.add(changed);

        if (shown) {
            const dismiss = (event) => {
                if (
                    event?.type !== "focusin" ||
                    !node.closest(".overlay")?.contains(event.target)
                ) {
                    hide("ready");
                }
            };

            for (const event of [
                "blur",
                "focusin",
                "visibilitychange",
                "pagehide",
                "resize",
                "popstate",
            ]) {
                addEventListener(event, dismiss, { signal });
            }

            node.closest(".session-menu, .sheet-body").addEventListener("scroll", dismiss, {
                signal,
            });
            timer = setTimeout(dismiss, 10_000);
        }

        return () => {
            if (shown) {
                node.textContent = "";
            }

            draftListeners.delete(changed);
            stop();
            controller.abort();
            clearTimeout(timer);
        };
    }, [mode]);

    if (!mode) {
        return null;
    }

    const toggle = () => {
        if (shown || !allowed(store.state) || document.hidden || !document.hasFocus()) {
            snippet.current.textContent = "";
            setMode("ready");

            return;
        }

        const text = read();

        if (text) {
            const chars = [...text.replace(/\s+/g, " ")];

            snippet.current.textContent =
                chars.slice(0, 80).join("") + (chars.length > 80 ? "…" : "");
            setMode("shown");
        }
    };

    return html`<button
        class=${menu ? "session-menu-item" : "list-item"}
        role=${menu ? "menuitem" : undefined}
        aria-expanded=${shown}
        onClick=${toggle}
    >
        <span>${shown ? "Hide draft" : "Peek at draft"}</span>
        <span class=${menu ? "session-menu-hint" : "muted small"}>this browser</span>
    </button>
    <div class="draft-preview" dir="auto" translate="no" ref=${snippet}></div>`;
}

function readLocalJson(key, person, fallback) {
    try {
        return JSON.parse(personStorage.get(key, person) ?? "null") ?? fallback;
    } catch {
        return fallback;
    }
}

function hasSavedDraft(id, person) {
    if ((personStorage.get(`draft.${id}`, person) ?? "").trim() !== "") {
        return true;
    }

    for (const key of ["attached", "quoteStrips"]) {
        const list = readLocalJson(`${key}.${id}`, person, null);

        if (Array.isArray(list) && list.length > 0) {
            return true;
        }
    }

    return false;
}

function readReleasedDraft(id, person) {
    const raw = personStorage.get(`draft.${id}`, person) ?? "";
    const pastes = readLocalJson(`pastes.${id}`, person, {});
    const expanded = raw && pastes && typeof pastes === "object" ? expandPastes(raw, pastes) : raw;
    const rawStrips = readLocalJson(`quoteStrips.${id}`, person, []);
    const strips = Array.isArray(rawStrips)
        ? rawStrips.filter((each) => typeof each === "string" && each.trim() !== "")
        : [];
    const rawAttached = readLocalJson(`attached.${id}`, person, []);
    const attachments = Array.isArray(rawAttached) ? rawAttached.length : 0;
    const parts = [
        ...strips.map((quote) =>
            quote
                .split("\n")
                .map((line) => `> ${line}`)
                .join("\n"),
        ),
        ...(expanded.trim() !== "" ? [expanded] : []),
    ];

    return {
        hasDraft: raw.trim() !== "" || strips.length > 0 || attachments > 0,
        text: parts.join("\n\n"),
        attachments,
    };
}

/**
 * Local-only read-only view of an unsent draft left in a released worktree worker.
 * Stays collapsed until the person opens it, never activates or sends, and clears on sign-out.
 */
export function ReleasedDraft({ conversationId }) {
    const person = !signedOut && canSteer() ? (store.state.me?.id ?? null) : null;
    const allowed = (state = store.state) =>
        !signedOut &&
        person !== null &&
        state.me?.id === person &&
        canSteer() &&
        (!state.me?.sessions || state.me.sessions.includes(conversationId));
    const [hasDraft, setHasDraft] = useState(() =>
        allowed() ? hasSavedDraft(conversationId, person) : false,
    );
    const [open, setOpen] = useState(false);
    const [confirming, setConfirming] = useState(false);
    const [, setRev] = useState(0);
    const panelId = useId();

    useLayoutEffect(() => {
        setOpen(false);
        setConfirming(false);

        if (!allowed()) {
            setHasDraft(false);

            return;
        }

        setHasDraft(hasSavedDraft(conversationId, person));

        const sync = () => {
            if (!allowed()) {
                setOpen(false);
                setConfirming(false);
                setHasDraft(false);

                return;
            }

            const next = hasSavedDraft(conversationId, person);

            setHasDraft(next);

            if (!next) {
                setOpen(false);
                setConfirming(false);
            } else {
                setRev((value) => value + 1);
            }
        };

        const changed = (target) => {
            if (target === conversationId || target === undefined) {
                sync();
            }
        };

        const stopStore = store.subscribe((state) => {
            if (!allowed(state)) {
                setOpen(false);
                setConfirming(false);
                setHasDraft(false);
            }
        });

        const hideOnLeave = () => {
            setOpen(false);
            setConfirming(false);
        };

        draftListeners.add(changed);
        addEventListener("pagehide", hideOnLeave);

        return () => {
            draftListeners.delete(changed);
            stopStore();
            removeEventListener("pagehide", hideOnLeave);
        };
    }, [conversationId, person]);

    if (!hasDraft || !allowed()) {
        return null;
    }

    const saved = open ? readReleasedDraft(conversationId, person) : null;

    if (open && !saved?.hasDraft) {
        return null;
    }

    const toggle = () => {
        if (!allowed()) {
            setOpen(false);
            setConfirming(false);
            setHasDraft(false);

            return;
        }

        setOpen((was) => !was);
        setConfirming(false);
    };

    const copy = () => {
        if (!allowed()) {
            return;
        }

        const current = readReleasedDraft(conversationId, person);

        if (current.text === "") {
            return;
        }

        copyText(current.text).then(
            () => notify("info", "Copied saved draft."),
            () => notify("error", "Could not copy the saved draft."),
        );
    };

    const discard = () => {
        if (!allowed()) {
            return;
        }

        drafts.set(conversationId, "");
        savePastes(conversationId, {});
        savePieces(conversationId, []);
        saveStrips(conversationId, []);
        saveAttached(conversationId, []);
        setOpen(false);
        setConfirming(false);
        setHasDraft(false);
        notify("info", "Discarded saved draft.");
    };

    return html`<div
        class="released-draft"
        data-part="released-draft"
        data-open=${open ? "true" : "false"}
    >
        <div class="released-draft-head">
            <span class="released-draft-label muted small">
                Saved draft · this browser only · read-only
            </span>
            <button
                type="button"
                class="button small ghost"
                aria-expanded=${open ? "true" : "false"}
                aria-controls=${panelId}
                onClick=${toggle}
            >
                ${open ? "Hide" : "Show saved draft"}
            </button>
        </div>
        ${
            open &&
            html`<div id=${panelId} class="released-draft-body">
                ${
                    saved.text !== "" &&
                    html`<pre class="released-draft-text" dir="auto" translate="no">${saved.text}</pre>`
                }
                ${
                    saved.attachments > 0 &&
                    html`<p class="muted small released-draft-note">
                        ${saved.attachments} unsent ${saved.attachments === 1 ? "attachment" : "attachments"} staged in this browser.
                    </p>`
                }
                <div class="released-draft-controls">
                    ${
                        saved.text !== "" &&
                        html`<button type="button" class="button small" onClick=${copy}>
                            Copy draft
                        </button>`
                    }
                    ${
                        confirming
                            ? html`<button
                                      type="button"
                                      class="button small danger"
                                      onClick=${discard}
                                  >
                                      Confirm discard
                                  </button>
                                  <button
                                      type="button"
                                      class="button small ghost"
                                      onClick=${() => setConfirming(false)}
                                  >
                                      Cancel
                                  </button>`
                            : html`<button
                                  type="button"
                                  class="button small ghost"
                                  onClick=${() => setConfirming(true)}
                              >
                                  Discard
                              </button>`
                    }
                </div>
            </div>`
        }
    </div>`;
}
