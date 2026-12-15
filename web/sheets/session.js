import { useContext, useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { isNetworkError, NETWORK_ERROR_MESSAGE } from "../api-client.js";
import { sessionActions } from "../extension-ui.js";
import { finishedUnseen } from "../seen.js";
import { DraftPreview } from "../session-draft.js";
import {
    deselectInList,
    markRead,
    selectedInList,
    selectFromList,
    setArchived,
} from "../sessions.js";
import {
    actions,
    attempt,
    canSteer,
    closeSheet,
    collab,
    isUnread,
    navigate,
    notify,
    scoped,
    sessionUnread,
    setUnread,
    store,
    worktreeReleasedOf,
} from "../store.js";
import { isPinned, movePin, togglePin } from "../theme.js";
import { copyText, html, scrimPress, Sheet, SheetInfo } from "../ui.js";

const linkOf = (id) => `${location.origin}/s/${id}`;

const copy = (text, what) =>
    copyText(text).then(
        () => notify("info", `Copied the ${what}.`),
        () => notify("error", `Could not copy the ${what}.`),
    );

let forking = false;

function fork(id) {
    if (forking) {
        return;
    }

    forking = true;
    attempt(async () => {
        let created;

        try {
            created = await actions.forkSession(id);
        } catch (error) {
            throw new Error(
                `Could not fork: ${isNetworkError(error) ? NETWORK_ERROR_MESSAGE : (error?.message ?? String(error))}`,
            );
        }

        navigate(created.id);
        notify("info", "Opened the fork. The original is unchanged.");
    }).finally(() => {
        forking = false;
    });
}

const newIn = (cwd) =>
    attempt(async () => {
        const created = await actions.createSession(cwd);

        navigate(created.id);
    });

function sessionItems(session, released) {
    const { id } = session;
    const steer = canSteer();
    // People invited to one session start none, and invite nobody.
    const starts = steer && !scoped();
    const pinned = !session.archived && isPinned(id);
    const pins = store.state.pinned.filter((each) =>
        store.state.sessions.some((one) => one.id === each && !one.archived),
    );

    return [
        [
            "Open and copy",
            { label: "Open in new tab", run: () => window.open(linkOf(id), "_blank", "noopener") },
            { label: "Copy link", run: () => copy(linkOf(id), "link") },
            { label: "Copy folder path", run: () => copy(session.cwd, "folder path") },
        ],
        [
            "This session",
            steer && {
                label: "Rename",
                opens: true,
                run: () => store.set({ sheet: { type: "rename", id } }),
            },
            starts && !released && { label: "Fork", run: () => fork(id) },
            starts &&
                !released && {
                    label: "New session in this folder",
                    run: () => newIn(session.cwd),
                },
            starts &&
                collab() && {
                    label: "Share",
                    opens: true,
                    run: () => store.set({ sheet: { type: "invite", session: id } }),
                },
        ],
        [
            "In this browser",
            !session.archived && {
                label: pinned ? "Unpin from the top" : "Pin to the top",
                hint: "this browser",
                run: () => togglePin(id),
            },
            pinned &&
                pins[0] !== id && {
                    label: "Move pin to top",
                    run: () => movePin(id, false),
                },
            pinned &&
                pins.at(-1) !== id && {
                    label: "Move pin to bottom",
                    run: () => movePin(id, true),
                },
            // Read for any reason (a mark, a finished run not seen, new chat) offers Mark read, which clears all of them:
            // rows have no hover button for it.
            !session.archived &&
                (isUnread(id) || finishedUnseen(session) || (collab() && sessionUnread(session))
                    ? { label: "Mark read", hint: "this browser", run: () => markRead([session]) }
                    : {
                          label: "Mark unread",
                          hint: "this browser",
                          run: () => setUnread(id, true),
                      }),
        ],
        [
            "Extensions",
            ...sessionActions().map((action) => ({
                label: action.label,
                hint: action.module,
                run: () => action.run([id]),
            })),
        ],
        [
            "Session list",
            selectedInList() > 0
                ? {
                      label: "Deselect all",
                      hint: `${selectedInList()} selected`,
                      run: deselectInList,
                  }
                : { label: "Select", run: () => selectFromList(id) },
        ],
        [
            null,
            steer && {
                label: session.archived ? "Unarchive" : "Archive",
                caution: !session.archived,
                run: () => setArchived([id], !session.archived),
            },
        ],
    ]
        .map(([title, ...items]) => ({ title, items: items.filter(Boolean) }))
        .filter((group) => group.items.length > 0);
}

const runItem = (each) => () => {
    if (!each.opens) {
        closeSheet();
    }

    each.run();
};

const sessionRow = (each) =>
    html`<button class=${`list-item ${each.caution ? "caution" : ""}`} onClick=${runItem(each)}>
        <span>${each.label}</span>
        ${each.hint && html`<span class="muted small">${each.hint}</span>`}
    </button>`;

export function SessionSheet({ id, at = null }) {
    const session = store.state.sessions.find((each) => each.id === id);
    const released = Boolean(worktreeReleasedOf(session));
    const groups = sessionItems(session, released);
    const preview =
        session.title == null &&
        !released &&
        html`<${DraftPreview} session=${session} menu=${!!at} />`;

    if (at) {
        return html`<${SessionMenu}
            title=${session.title ?? "New session"}
            groups=${groups}
            at=${at}
            preview=${preview}
        />`;
    }

    return html`<${Sheet} title=${session.title ?? "New session"} onClose=${closeSheet} size="small">
        ${preview}
        ${groups.map(
            (group) => html`<div class="session-sheet-group" role="group" aria-label=${group.title}>
                ${group.title && html`<div class="group-title">${group.title}</div>`}
                <div class="sheet-list">
                    ${group.items.map((each) => sessionRow(each))}
                </div>
            </div>`,
        )}
    <//>`;
}

function SessionMenu({ title, groups, at, preview }) {
    const info = useContext(SheetInfo);
    const box = useRef(null);

    useLayoutEffect(() => {
        const menu = box.current;
        let placed = false;

        const place = () => {
            const draft = menu.querySelector(".draft-preview");

            if (draft) {
                menu.style.maxHeight = "";
            }

            // Unscaled: the opening animation scales the menu, and a scaled size is a little short.
            const width = menu.offsetWidth;
            const height = menu.offsetHeight;
            const flipX = at.x + width + 8 > innerWidth;
            const flipY = !placed && at.y + height + 8 > innerHeight;
            const left = flipX ? Math.max(8, at.x - width) : at.x;
            const top = placed
                ? Math.max(8, Math.min(parseFloat(menu.style.top), innerHeight - height - 8))
                : flipY
                  ? Math.max(8, at.y - height)
                  : at.y;

            if (!placed) {
                menu.style.transformOrigin = `${flipX ? "right" : "left"} ${flipY ? "bottom" : "top"}`;
            }

            placed = true;

            menu.style.left = `${left}px`;
            menu.style.top = `${top}px`;

            if (draft) {
                menu.style.maxHeight = `calc(100dvh - ${top + 8}px)`;
            }
        };

        place();

        if (!info?.closing) {
            menu.focus({ preventScroll: true });
        }

        const resized = new ResizeObserver(() => requestAnimationFrame(place));

        resized.observe(menu.querySelector(".draft-preview") ?? menu);

        return () => resized.disconnect();
    }, [at.x, at.y]);

    useEffect(() => {
        const onKey = (event) => {
            if (
                event.key !== "Escape" ||
                event.isComposing ||
                event.keyCode === 229 ||
                event.defaultPrevented ||
                store.state.launcher ||
                store.state.auth ||
                info?.closing
            ) {
                return;
            }

            event.preventDefault();
            closeSheet();
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, [info?.closing]);

    const onKeyDown = (event) => {
        // Here as well as on the window: the menu has the focus from its first frame, before effects run.
        if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            closeSheet();

            return;
        }

        const items = [...box.current.querySelectorAll("button")];
        const index = items.indexOf(document.activeElement);
        let target;

        if (event.key === "ArrowDown") {
            target = items[(index + 1) % items.length];
        } else if (event.key === "ArrowUp") {
            target = items[(index - 1 + items.length) % items.length];
        } else if (event.key === "Home") {
            target = items[0];
        } else if (event.key === "End") {
            target = items.at(-1);
        } else if (event.key === "Tab") {
            target = items[(index + (event.shiftKey ? -1 : 1) + items.length) % items.length];
        }

        if (target) {
            event.preventDefault();
            target.focus();
        }
    };

    const onScrimMenu = (event) => {
        if (event.target === event.currentTarget) {
            event.preventDefault();
            closeSheet();
        }
    };

    return html`<div
        class="overlay pop-overlay"
        onMouseDown=${scrimPress(closeSheet)}
        onContextMenu=${onScrimMenu}
    >
        <section
            class="pop-menu session-menu"
            data-part="session-menu"
            data-state=${info?.closing ? "closing" : undefined}
            ref=${box}
            role="menu"
            aria-label=${title}
            tabindex="-1"
            onKeyDown=${onKeyDown}
            onContextMenu=${(event) => event.preventDefault()}
        >
            ${preview}
            ${groups.map(
                (group) => html`<div class="session-menu-group" role="group">
                    ${group.items.map(
                        (each) => html`<button
                            class=${`session-menu-item ${each.caution ? "caution" : ""}`}
                            role="menuitem"
                            onClick=${runItem(each)}
                        >
                            <span>${each.label}</span>
                            ${each.hint && html`<span class="session-menu-hint">${each.hint}</span>`}
                        </button>`,
                    )}
                </div>`,
            )}
        </section>
    </div>`;
}
