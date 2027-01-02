// The menu of a session, and its sheet on a phone: how its rows are drawn. `session-actions.js` says which rows there are
// and does what they say, once for each real press.
import { useContext, useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { takePress } from "../press.js";
import { listRow, screenRows, sheetBody, useOpenSheet } from "../screen-view.js";
import { dispatch, menuOf, sessionOf } from "../session-actions.js";
import { DraftPreview } from "../session-draft.js";
import { closeSheet, store, worktreeReleasedOf } from "../store.js";
import { html, ResetView, scrimPress, Sheet, SheetInfo } from "../ui.js";

const sessionRow = (each, press) =>
    listRow(
        each.id,
        html`<button key=${each.id} class=${`list-item ${each.caution ? "caution" : ""}`} onClick=${press(each)}>
            <span>${each.label}</span>
            ${each.hint && html`<span class="muted small">${each.hint}</span>`}
        </button>`,
    );

export function SessionSheet({ id, at = null }) {
    const session = sessionOf(id);
    const sheet = useOpenSheet("session");
    const released = Boolean(worktreeReleasedOf(session));
    const { groups, key } = menuOf(session);
    const shown = {
        me: store.state.me?.id,
        key,
        stands: () => Boolean(sheet) && store.state.sheet === sheet,
        leave: closeSheet,
    };
    const preview =
        session.title == null &&
        !released &&
        html`<${DraftPreview} session=${session} menu=${!!at} />`;

    const press = (each) => (event) => {
        if (takePress(event)) {
            dispatch(each, id, shown);
        }
    };

    // Both forms give a person's own view the same rows, drawn as that form draws them. `run` comes with a press that
    // `screen-view.js` took, and then goes the way of the app's own button.
    const describe = () => {
        const rows = groups.flatMap((group) =>
            group.items.map((each) => ({ ...each, group: group.title })),
        );
        const { list, parts, required, find, name } = screenRows(
            "item",
            rows,
            ({ id: item, label, group, caution }) => ({
                id: item,
                label,
                group,
                caution: Boolean(caution),
            }),
            (each) => (at ? menuItem : sessionRow)(each, press),
            ({ label, hint }) => [label, hint],
        );

        return {
            model: { sessions: Object.freeze([id]), items: list },
            actions: {
                run: (item) => {
                    const each = find(item);

                    if (each) {
                        dispatch(each, id, shown);
                    }
                },
            },
            parts: preview ? { Draft: () => preview, ...parts } : parts,
            required,
            name,
        };
    };

    if (at) {
        return html`<${SessionMenu}
            title=${session.title ?? "New session"}
            groups=${groups}
            at=${at}
            preview=${preview}
            describe=${describe}
            press=${press}
        />`;
    }

    return html`<${Sheet} title=${session.title ?? "New session"} onClose=${closeSheet} size="small" describe=${describe}>
        ${preview}
        ${groups.map(
            (group) => html`<div class="session-sheet-group" role="group" aria-label=${group.title}>
                ${group.title && html`<div class="group-title">${group.title}</div>`}
                <div class="sheet-list">
                    ${group.items.map((each) => sessionRow(each, press))}
                </div>
            </div>`,
        )}
    <//>`;
}

const menuItem = (each, press) =>
    listRow(
        each.id,
        html`<button
            key=${each.id}
            class=${`session-menu-item ${each.caution ? "caution" : ""}`}
            role="menuitem"
            onClick=${press(each)}
        >
            <span>${each.label}</span>
            ${each.hint && html`<span class="session-menu-hint">${each.hint}</span>`}
        </button>`,
    );

function SessionMenu({ title, groups, at, preview, describe, press }) {
    const open = useOpenSheet("session");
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
            ${sheetBody(
                open,
                title,
                closeSheet,
                html`${preview}
                ${groups.map(
                    (group) => html`<div class="session-menu-group" role="group">
                        ${group.items.map((each) => menuItem(each, press))}
                    </div>`,
                )}`,
                describe,
            )}
            <${ResetView} type="session" />
        </section>
    </div>`;
}
