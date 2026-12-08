import { useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { sessionActions } from "../extension-ui.js";
import { peersRelayActive } from "../peers-store.js";
import { finishedUnseen } from "../seen.js";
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
} from "../store.js";
import { isPinned, movePin, togglePin } from "../theme.js";
import { copyText, html, item, scrimPress, Sheet } from "../ui.js";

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
        const created = await actions.forkSession(id);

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

function sessionItems(session) {
    const { id } = session;
    const steer = canSteer();
    // People invited to one session start none, and invite nobody.
    const starts = steer && !scoped();
    const pinned = !session.archived && isPinned(id);
    const pins = store.state.pinned.filter((each) =>
        store.state.sessions.some((one) => one.id === each && !one.archived),
    );
    const canMoveToPeer =
        starts &&
        peersRelayActive(store.state) &&
        !session.cwd?.includes("://") &&
        !session.peerOrigin &&
        (store.state.peersData?.groups ?? []).some(
            (group) => group?.status?.actions?.canTransfer === true,
        );

    return [
        [
            { label: "Open in new tab", run: () => window.open(linkOf(id), "_blank", "noopener") },
            { label: "Copy link", run: () => copy(linkOf(id), "link") },
            { label: "Copy folder path", run: () => copy(session.cwd, "folder path") },
        ],
        [
            steer && {
                label: "Rename",
                opens: true,
                run: () => store.set({ sheet: { type: "rename", id } }),
            },
            starts && { label: "Fork", run: () => fork(id) },
            starts && { label: "New session in this folder", run: () => newIn(session.cwd) },
            canMoveToPeer && {
                label: "Move to paired Pocket…",
                opens: true,
                run: () => store.set({ sheet: { type: "peer-transfer", id } }),
            },
            starts &&
                collab() && {
                    label: "Share",
                    opens: true,
                    run: () => store.set({ sheet: { type: "invite", session: id } }),
                },
        ],
        [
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
        sessionActions().map((action) => ({
            label: action.label,
            hint: action.module,
            run: () => action.run([id]),
        })),
        [
            selectedInList() > 0
                ? {
                      label: "Deselect all",
                      hint: `${selectedInList()} selected`,
                      run: deselectInList,
                  }
                : { label: "Select", run: () => selectFromList(id) },
            steer && {
                label: session.archived ? "Unarchive" : "Archive",
                run: () => setArchived([id], !session.archived),
            },
        ],
    ]
        .map((group) => group.filter(Boolean))
        .filter((group) => group.length > 0);
}

const runItem = (each) => () => {
    if (!each.opens) {
        closeSheet();
    }

    each.run();
};

export function SessionSheet({ id, at = null }) {
    const session = store.state.sessions.find((each) => each.id === id);
    const groups = sessionItems(session);

    if (at) {
        return html`<${SessionMenu} title=${session.title ?? "New session"} groups=${groups} at=${at} />`;
    }

    return html`<${Sheet} title=${session.title ?? "New session"} onClose=${closeSheet}>
        <div class="sheet-list">
            ${groups.flat().map((each) => item(each.label, runItem(each), each.hint))}
        </div>
    <//>`;
}

function SessionMenu({ title, groups, at }) {
    const box = useRef(null);

    useLayoutEffect(() => {
        const menu = box.current;
        // Unscaled: the opening animation scales the menu, and a scaled size is a little short.
        const width = menu.offsetWidth;
        const height = menu.offsetHeight;
        const left = at.x + width + 8 > innerWidth ? Math.max(8, at.x - width) : at.x;
        const top = at.y + height + 8 > innerHeight ? Math.max(8, at.y - height) : at.y;

        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        menu.focus({ preventScroll: true });
    }, [at.x, at.y]);

    useEffect(() => {
        const onKey = (event) =>
            event.key === "Escape" && !event.isComposing && event.keyCode !== 229 && closeSheet();

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, []);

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
            ref=${box}
            role="menu"
            aria-label=${title}
            tabindex="-1"
            onKeyDown=${onKeyDown}
            onContextMenu=${(event) => event.preventDefault()}
        >
            ${groups.map(
                (group) => html`<div class="session-menu-group" role="group">
                    ${group.map(
                        (each) => html`<button
                            class="session-menu-item"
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
