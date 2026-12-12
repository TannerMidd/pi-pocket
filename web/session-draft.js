// The list and launcher show the shape of a local draft, never its words or filenames.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { draftChanged, draftListeners } from "./composer-state.js";
import { personStorage } from "./person-storage.js";
import { canSteer, store } from "./store.js";
import { html } from "./ui.js";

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
        const match = /:(?:draft|attached|quoteStrips)\.(\d+)$/.exec(key);

        if (match) {
            draftChanged(Number(match[1]));
        }
    }
});

/** Only visible titles read their own keys. Changes in a box do not redraw the whole session list. */
export function DraftLabel({ session, labelId }) {
    const ref = useRef(null);
    const [label, setLabel] = useState("");
    const { id } = session;
    const untitled = session.title == null;
    const person = canSteer() && store.state.me?.id;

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

    const counted = typeof label === "number";
    const hint = counted ? `Draft · ${label} ${label === 1 ? "word" : "words"}` : label;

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
