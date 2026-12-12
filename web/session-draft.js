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

        const count = text.split(/\s+/).length;

        return `Draft · ${count} ${count === 1 ? "word" : "words"}`;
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

    return html`<span ref=${ref} id=${labelId} class="session-draft" aria-hidden="true">${label}</span>`;
}
