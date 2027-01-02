// The Files panel: its bar with the two tabs, Files and Changes. It docks beside the conversation, one panel at a time,
// and covers the screen on phones.

const WIDTH_KEY = "pocket.filesWidth";
const PANEL = ".files-tile";

export function createPanel(pocket, kit, { state, changes, FilesTab, Review, hide }) {
    const { html, Icon, Slide, useRef } = pocket;
    const { sessions, useSession, useShown } = kit;

    /** Drag the panel's left edge to resize it on wide screens; double-click goes back to the usual width. */
    function ResizeEdge() {
        const root = document.documentElement;

        const start = (event) => {
            if (event.button !== 0) {
                return;
            }

            event.preventDefault();
            const panel = event.currentTarget.parentElement;
            const { width } = panel.getBoundingClientRect();
            const startX = event.clientX;

            pocket.dragWidth(event, {
                element: panel,
                property: "flex-basis",
                widthAt: (each) => Math.max(0, Math.round(width + startX - each.clientX)),
                done: () => {
                    // CSS can limit a drag: save only a visible change, not the overshoot.
                    const actual = Math.round(panel.getBoundingClientRect().width);

                    if (actual > 0 && actual !== Math.round(width) && pocket.panelsBeside()) {
                        root.style.setProperty("--files-w", `${actual}px`);
                        localStorage.setItem(WIDTH_KEY, String(actual));
                    }
                },
            });
        };

        const reset = () => {
            localStorage.removeItem(WIDTH_KEY);
            root.style.removeProperty("--files-w");
        };

        return html`<div
            class="resize-handle files-resize"
            role="separator"
            aria-orientation="vertical"
            title="Drag to resize · double-click to reset"
            onPointerDown=${start}
            onDblClick=${reset}
        ></div>`;
    }

    const saved = Number(localStorage.getItem(WIDTH_KEY));

    if (saved > 0) {
        document.documentElement.style.setProperty("--files-w", `${saved}px`);
    }

    return function Panel({ beside, leaving }) {
        const { cwd } = useSession();
        const { tab } = useShown();
        const { changes: changed } = changes.useChanges(true);
        // Pi's edits git does not list count too: outside a repository, they are all there is.
        const count = changed ? changed.files.length + changed.piOnly.length : 0;
        const tabs = useRef(null);
        const marker = pocket.useSlide(tabs, "button.on", "x", `${tab}:${count}`);
        const path = cwd === null ? "" : sessions().short(cwd);
        const start = Math.max(0, path.lastIndexOf("/"), path.lastIndexOf("\\"));
        const covering = !beside && !leaving;
        const hint = pocket.keyHint("files");

        // Over the conversation, back closes the panel.
        pocket.useBack(covering, hide);

        return html`<section
            class=${`files-tile window ${leaving ? "leaving" : ""}`}
            data-dock=""
            data-part="files-panel"
            data-state=${leaving ? "closing" : undefined}
            role=${beside ? undefined : "dialog"}
            aria-modal=${beside ? undefined : "true"}
            aria-label="Files"
            tabindex="-1"
            inert=${leaving}
        >
            <${ResizeEdge} />
            <header class="files-bar">
                ${
                    !beside &&
                    html`<button
                        class="icon-button files-back"
                        type="button"
                        aria-label="Back to the conversation"
                        title=${`Back${hint}`}
                        onClick=${hide}
                    >
                        <${Icon} name="back" size=${22} />
                    </button>`
                }
                <div class="files-tabs" role="tablist" aria-label="Files and changes" ref=${tabs}>
                    <${Slide} box=${marker} axis="x" />
                    <button
                        type="button"
                        role="tab"
                        aria-selected=${tab === "files" ? "true" : "false"}
                        class=${tab === "files" ? "on" : ""}
                        onClick=${() => state.set({ tab: "files" })}
                    >
                        Files
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected=${tab === "changes" ? "true" : "false"}
                        class=${tab === "changes" ? "on" : ""}
                        onClick=${() => state.set({ tab: "changes" })}
                    >
                        Changes ${count > 0 && html`<span class="files-count">${count}</span>`}
                    </button>
                </div>
                <span class="files-root" title=${cwd}>
                    <span>${path.slice(0, start)}</span><bdi>${path.slice(start)}</bdi>
                </span>
                ${
                    beside &&
                    html`<button
                        class="icon-button"
                        type="button"
                        aria-label="Close the files"
                        title=${`Close${hint}`}
                        onClick=${hide}
                    >
                        <${Icon} name="close" size=${17} />
                    </button>`
                }
            </header>
            <div class="files-body" role="tabpanel" aria-label="Files" hidden=${tab !== "files"}>
                <${FilesTab} changed=${changed} covering=${covering} leave=${hide} />
            </div>
            <div
                class="files-body"
                role="tabpanel"
                aria-label="Changes"
                hidden=${tab !== "changes"}
            >
                <${Review} active=${tab === "changes"} covering=${covering} />
            </div>
        </section>`;
    };
}

/**
 * The keys follow the panel. A dock that closes can take its own button along, so the focus goes back to where it came
 * from; and Alt+E, and only that key, puts it in Go to file.
 */
export function createFocus(pocket, state, keysFree) {
    const coarse = () => matchMedia("(pointer: coarse)").matches;
    const isShown = () => pocket.isPanelOpen("files");
    // Only the key sends typing to Go to file. Do not repeat it when a session restores its dock.
    let keyAsk = null;
    const openers = new WeakMap();

    return {
        /** Before the panel shows or hides (`opening`). */
        follow(opening) {
            const before = document.activeElement;
            const opener = opening ? null : openers.get(document.querySelector(PANEL));
            // Choosing a match removes its row. Focus can already be on the body by the next Alt+E.
            const returning = opener && (before === document.body || before?.closest(PANEL));
            const following =
                before?.matches(":focus-visible") &&
                before.closest(opening ? ".files-toggle" : PANEL);
            // A resize can turn the dock into a dialog: Alt+E still returns to its opener.
            const resized = returning && !pocket.panelsBeside() && !coarse();

            if (pocket.panelsBeside() ? !(returning || following) : !resized) {
                return;
            }

            const id = pocket.conversationId();

            requestAnimationFrame(() => {
                // An inert dock can still have a rectangle and own focus until the next layout.
                const stayed =
                    !resized && !before?.closest("[inert]") && before?.getClientRects().length;

                if (
                    pocket.conversationId() !== id ||
                    isShown() !== opening ||
                    (!pocket.panelsBeside() && !resized) ||
                    (document.activeElement !== document.body &&
                        (document.activeElement !== before || stayed))
                ) {
                    return;
                }

                const keyboard = coarse() && opener?.matches("input, textarea, [contenteditable]");
                const target =
                    !keyboard && opener?.getClientRects().length
                        ? opener
                        : document.querySelector(
                              opening ? '.files-tabs [aria-selected="true"]' : ".files-toggle",
                          );

                if (target?.getClientRects().length) {
                    target.focus({ preventScroll: true });
                } else if (!opening && !coarse()) {
                    document.querySelector(".composer textarea")?.focus({ preventScroll: true });
                }
            });
        },
        /** The key showed the panel just now, or hid it. */
        byKey() {
            const { ask, tab } = state.get();

            keyAsk = isShown() && tab === "files" ? ask : null;
        },
        /** The Files tab is laid out for `ask`: `covered`, the open file hides the tree. */
        shown(ask, tree, covered) {
            if (ask !== keyAsk) {
                return;
            }

            keyAsk = null;

            const panel = tree?.closest(PANEL);
            const opener = document.activeElement;

            if (!panel || state.get().tab !== "files" || !keysFree()) {
                return;
            }

            if (pocket.panelsBeside() && opener !== document.body) {
                openers.set(panel, opener);
            }

            // A covering panel must record its opener first, even if it reopens mid-slide.
            queueMicrotask(() => {
                if (document.activeElement === opener || document.activeElement === panel) {
                    tree.querySelector(covered ? ".ft-view-head button" : ".ft-filter")?.focus({
                        preventScroll: true,
                    });
                }
            });
        },
    };
}
