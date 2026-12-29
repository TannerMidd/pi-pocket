// What the module's parts share: the session as it is now, what the module keeps, and small pieces of the interface.
import { nameParts } from "./paths.js";

const NO_SESSION = Object.freeze({ id: null, ready: false, cwd: "", canSteer: false });

export function createKit(pocket, state) {
    const { html, useEffect, useLayoutEffect, useReducer, useState } = pocket;
    const sessions = () => pocket.use("core:sessions");
    const files = () => pocket.use("core:files");

    /** The session that the tab shows: the same object while nothing in it changes. */
    const session = () => sessions()?.get() ?? NO_SESSION;

    /** The panel and the viewer are for people who can steer: they read files as Pi would, in a local folder. */
    const available = (now = session()) =>
        now.id !== null && now.canSteer && !now.missing && !now.released && !now.remote;

    /** Draw again when what `subscribe` tells of changes. */
    function useChanges(subscribe) {
        const [, draw] = useReducer((count) => count + 1, 0);

        useEffect(() => {
            const stop = subscribe(draw);

            // It can have changed between the draw and now.
            draw();

            return stop;
        }, []);
    }

    function useSession() {
        useChanges((run) => sessions()?.subscribe(run) ?? (() => {}));

        return session();
    }

    function useShown() {
        useChanges(state.subscribe);

        return state.get();
    }

    /** The width of an element, kept current as it resizes. */
    function useWidth(ref, active = true) {
        const [width, setWidth] = useState(0);

        useLayoutEffect(() => {
            const element = ref.current;

            if (!active || !element) {
                return;
            }

            setWidth(element.clientWidth);
            const observer = new ResizeObserver(([entry]) => {
                // A hidden tab has no width. Keep its tree, diff layout and scroll position intact.
                if (entry.contentRect.width > 0) {
                    setWidth(Math.round(entry.contentRect.width));
                }
            });

            observer.observe(element);

            return () => observer.disconnect();
        }, [active]);

        return width;
    }

    /** A name that can break at a folder or a word, with no spaces added to its text. */
    function label(name) {
        const parts = nameParts(name);

        return parts.length === 1
            ? name
            : parts.map((part, index) => html`${index > 0 && html`<wbr />`}${part}`);
    }

    /** Whether a click asks for the file manager and not the viewer: Ctrl (⌘ on a Mac) held, by the owner. */
    const revealAsked = (event) => (APPLE ? event.metaKey : event.ctrlKey) && session().owner;

    /** Show a path, selected, in the file manager of the machine that the server runs on. */
    const revealFile = (path) =>
        files()
            .reveal(session().id, path)
            .then(
                () => pocket.notify("info", "Shown in the file manager on the server's machine."),
                failed,
            );

    /** Say what went wrong; nothing for a request that the person left behind. */
    function failed(error) {
        if (error?.name !== "AbortError") {
            pocket.notify("error", error?.message ?? String(error));
        }
    }

    return {
        session,
        sessions,
        files,
        available,
        useChanges,
        useSession,
        useShown,
        useWidth,
        label,
        revealAsked,
        revealFile,
        failed,
    };
}

export const APPLE = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? "");

/** A change's kind as one letter, as git status writes it; `new` is a file git does not track yet. */
export const KIND_LETTERS = { modified: "M", added: "A", deleted: "D", renamed: "R", new: "N" };

/** Whether the focus is on nothing that can keep it. */
export function focusLost() {
    const active = document.activeElement;

    return (
        active === null ||
        active === document.body ||
        !active.isConnected ||
        Boolean(active.closest("[inert]"))
    );
}

export async function copyText(text) {
    if (navigator.clipboard?.writeText) {
        return navigator.clipboard.writeText(text);
    }

    // A page that is not on https has no clipboard.
    const area = document.createElement("textarea");

    area.value = text;
    area.style.cssText = "position:fixed;opacity:0;top:0;left:0";
    document.body.append(area);
    area.select();
    const copied = document.execCommand("copy");

    area.remove();

    if (!copied) {
        throw new Error("Could not copy.");
    }
}
