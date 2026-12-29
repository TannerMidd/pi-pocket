// The rows of the list: a session, the lead of a family, and "+N more".

/** Chain links, for linked sessions, so they stay distinct from subagents' fork. */
const LINK_ICON =
    "m9.7 14.3 4.6-4.6 M9.2 10.1l-2.1 2.1a3.8 3.8 0 0 0 5.4 5.4l2.1-2.1 M14.8 13.9l2.1-2.1a3.8 3.8 0 0 0-5.4-5.4L9.4 8.5";

/** The text with what matched the search marked, where the browser cannot mark it by itself (`marks.js`). */
export function markedText(html, text, needle) {
    const at = needle ? text.toLowerCase().indexOf(needle) : -1;

    if (at === -1) {
        return text;
    }

    const end = at + needle.length;

    return html`${text.slice(0, at)}<mark>${text.slice(at, end)}</mark>${text.slice(end)}`;
}

/** "2 working · 1 failed subagents": a session's subagents, for the fork's tooltip. */
function subagentsTip(agents) {
    const kinds = ["working", "waiting", "failed"].filter((kind) => agents[kind] > 0);
    const total = kinds.reduce((sum, kind) => sum + agents[kind], 0);

    return `${kinds.map((kind) => `${agents[kind]} ${kind}`).join(" · ")} subagent${total === 1 ? "" : "s"}`;
}

/** Where it rises in, its indent under a lead, and the room for its count and its buttons. */
function rowStyle({
    arrival = null,
    depth = 0,
    kids = null,
    trouble = 0,
    chevron = false,
    acts = 0,
}) {
    const count = kids?.toLocaleString().length;
    const width = Math.ceil(25 + 6.6 * count + (trouble > 0 ? 9 : 0) + (chevron ? 13 : 0));
    const style = [
        arrival !== null && `--i:${arrival}`,
        depth > 0 && `--linked-depth:${depth}`,
        kids !== null && `--fold-w:${width}px`,
        acts > 0 && `--acts:${acts}`,
    ].filter(Boolean);

    return style.length > 0 ? style.join(";") : undefined;
}

/** Escape in a row whose call is open folds it. */
function closeReview(event) {
    if (event.key !== "Escape" || event.defaultPrevented) {
        return;
    }

    const review = event.currentTarget.querySelector("[data-review]");

    event.preventDefault();
    event.stopPropagation();
    review?.focus({ preventScroll: true });
    review?.click();
}

/**
 * Sessions whose rows the page has drawn: a row rises in only the first time. Those that show as the module comes (in
 * the version before it, or the app's own plain list) do not rise again.
 */
const shownRows = new Set(
    Array.from(document.querySelectorAll(".session-row[data-id]"), (row) => Number(row.dataset.id)),
);
/** Rows past this place show at once: they are out of sight, and each one that rises costs at every frame. */
const RISING_ROWS = 30;
/** For ids of their own: a session can have a row in more than one list. */
let rowsMade = 0;

export function createRow(pocket, { app }) {
    const { html, Icon, useState } = pocket;

    /** The lines from a lead to the sessions under it. */
    function Branches({ branches }) {
        if (!branches || branches.length === 0) {
            return null;
        }

        const visible = branches.slice(-3);

        return html`<span class="session-branches" data-part="session-branches" aria-hidden="true">
            ${visible.map(
                (goesOn, at) =>
                    html`<span
                        class=${`${goesOn ? "continues" : ""} ${at === visible.length - 1 ? "elbow" : ""}`}
                    ></span>`,
            )}
        </span>`;
    }

    /** How many sessions are under one, and a dot when one of them needs the person. */
    const familyCount = (kids, trouble, chevron = false) => html`
        <${Icon} path=${LINK_ICON} size=${11} />
        <span class="fold-count">${kids.toLocaleString()}</span>
        ${trouble > 0 && html`<span class="fold-alert"></span>`}
        ${chevron && html`<${Icon} name="down" size=${10} class="fold-chevron" />`}
    `;

    /** Shows the sessions under one in the list (`onToggle`), or opens their index. */
    function FamilyButton({ id, kids, trouble, expanded = false, onToggle = null }) {
        const need = trouble ? `, ${trouble} need attention` : "";
        const tip = `${kids.toLocaleString()} linked${need}`;

        if (onToggle) {
            const noun = kids === 1 ? "linked session" : "linked sessions";

            return html`<button
                class=${`session-fold ${expanded ? "expanded" : "folded"}`}
                data-part="session-fold"
                data-family-toggle=${id}
                aria-expanded=${expanded}
                aria-label=${`${expanded ? "Collapse" : "Expand"} ${kids} ${noun}${need}`}
                title=${tip}
                onClick=${(event) => onToggle(id, event.currentTarget)}
            >
                <span class="family-browse-label">${familyCount(kids, trouble, true)}</span>
            </button>`;
        }

        return html`<button
            class="session-fold"
            data-part="session-fold"
            data-family-open=${`row-${id}`}
            aria-label=${kids === 0 ? "Browse archived links" : `Browse ${kids} linked sessions${need}`}
            title=${kids === 0 ? "Archived links only" : tip}
            onClick=${(event) =>
                app().index(String(id), {
                    from: event.currentTarget,
                    filter: kids === 0 ? "archived" : "all",
                })}
        >
            <span class="family-browse-label">${familyCount(kids, trouble)}</span>
        </button>`;
    }

    /**
     * The lead of a family in Priority, where the group holds only some of its sessions: a muted row that opens it, with
     * its count. It is not a session of the group, so it has no `data-id`, no selection, and no number.
     */
    function LeadRow({ session, on }) {
        const { id, title, trouble } = session;
        const kids = session.kids ?? 0;

        return html`<div
            class="session-row lead-row with-fold"
            data-part="session-lead"
            data-lead=${id}
            style=${rowStyle({ kids, trouble })}
        >
            <button
                class="session lead"
                data-part="session-lead-button"
                title=${title}
                onClick=${() => on.lead(id)}
            >
                <span class="session-mark">
                    <span
                        class=${`state-mark ${session.mark.shape}`}
                        style=${`--folder:${session.color}`}
                        aria-hidden="true"
                    ></span>
                </span>
                <span class="session-title">${title}</span>
                <span class="session-side">
                    <span class="fold-gap" aria-hidden="true">${familyCount(kids, trouble)}</span>
                </span>
            </button>
            <${FamilyButton} id=${id} kids=${kids} trouble=${trouble} />
        </div>`;
    }

    /** What a lead has past the few that show, or Recent past its shortcuts: their index, filtered where it can. */
    function MoreRow({ item }) {
        const { lead, count, filter, depth, branches } = item;
        const label = item.label ?? `${count} more linked sessions of ${lead.title}`;

        return html`<div
            class="session-row family-more-row"
            data-part="session-more-family"
            style=${`--linked-depth:${depth}`}
        >
            <${Branches} branches=${branches} />
            <button
                class="family-more"
                data-family-open=${item.opener ?? `more-${lead.id}`}
                aria-label=${label}
                onClick=${(event) =>
                    app().index(item.scope ?? String(lead.id), {
                        from: event.currentTarget,
                        filter,
                    })}
            >
                +${count.toLocaleString()} more
            </button>
        </div>`;
    }

    /** What modules put on a row, under its title (`pocket.sessionChips`). */
    function Chips({ chips, press }) {
        return html`<span class="session-chips" data-part="session-chips">
            ${chips.map(({ key, label, title, run, more }) => {
                const text = html`<span class="session-chip-text">${label}</span>`;

                if (!run && !more) {
                    // A tap on it is one on its row.
                    return html`<span
                        key=${key}
                        class="session-chip"
                        data-part="session-chip"
                        title=${title}
                        ...${press}
                        >${text}</span
                    >`;
                }

                return html`<button
                    key=${key}
                    type="button"
                    class=${`session-chip ${more ? "more" : ""}`}
                    data-part="session-chip"
                    title=${title}
                    aria-label=${more ? `${label} more: ${title}` : undefined}
                    onClick=${run ?? (() => pocket.notify("info", title))}
                >
                    ${text}
                </button>`;
            })}
        </span>`;
    }

    /**
     * One session: its folder's color in the shape of its state, its title, then its subagents and commands, who else is
     * there, and a state or an age. Its folder, model, and tags are in its tooltip and its description; Appearance's
     * Session details also shows the folder and the tags under the title. The list draws it again only when one of its
     * props changes (`rows.js`), so it reads nothing else that changes.
     */
    function SessionRow({
        session,
        index,
        on,
        slot,
        depth,
        branches,
        crumb,
        details,
        hit,
        needle,
        number,
        ago,
        limit,
        chips,
        showTags,
        rowDetails,
        folders,
        acts,
        extras,
        kids,
        canExpand,
        familyExpanded,
        selected,
        open,
        glow,
        asking,
    }) {
        const { id, title, mark, agents, trouble, marked, finished } = session;
        const { Ask, Draft, Person } = app();
        // Where it rises in, in turn, when it is new to the page; null when it shows as it was.
        const [arrival] = useState(() => {
            const fresh = !shownRows.has(id) && index < RISING_ROWS && depth === 0;

            shownRows.add(id);

            return fresh ? index : null;
        });
        const [own] = useState(() => ++rowsMade);
        // A finger held on it, before its actions open: the list's press sets it, and only this row draws again.
        const [pressing, setPressing] = useState(false);
        const needs = slot === "needs";
        const need = needs ? session.needsYou : null;
        const path = pocket.use("core:sessions").short(session.cwd);
        const project = rowDetails && !folders && !details && !hit && !crumb && path && !needs;
        const words = markedText(html, title, needle);
        const draftId = `list-draft-${own}`;
        const aboutId = `list-about-${own}`;
        const name = html`<${Draft} id=${id} labelId=${draftId} />${
                project ? html`<span class="session-name">${words}</span>` : words
            }`;
        const where = [
            session.branch === null ? path : `${path} ⎇ ${session.branch}`,
            session.model,
        ].filter(Boolean);
        // Tags show only with Session details, other chips always.
        const tags = chips.flatMap((chip) => chip.tag ?? []).join(", ");
        const shownChips = showTags ? chips : chips.filter((chip) => chip.tag === undefined);
        const about = [...(folders ? where.reverse() : where), tags && `Tags: ${tags}`]
            .filter(Boolean)
            .join(" · ");
        // The Working group says it already; there a session at its limit says when it goes on.
        const until = slot === "working" ? limit : undefined;
        const status =
            until || (slot === "working" && session.status?.indicated) ? null : session.status;
        const label = status?.label ?? mark.label;
        const at = new Date(session.at).toLocaleString();
        const live = agents.working + agents.waiting;
        // Failed subagents alone are not said again where the row's status says "Agent failed".
        const agentsSaid =
            agents.failed > 0 && !(session.failed && (finished || marked)) && until === undefined;
        const fork = session.waits === null && (live > 0 || (agents.failed > 0 && !agentsSaid));
        const why = need === null ? null : session.why;
        const tip = [title, why || status?.text, about].filter(Boolean).join(" · ");
        const buttons = needs ? [] : acts;
        const press = {
            onPointerDown: (event) => on.select(event, id, setPressing),
            onClick: (event) => on.pick(event, id),
            onContextMenu: (event) => on.menu(event, id),
        };
        const second = hit || details;
        const kind = [
            "session-row",
            buttons.length > 0 && "with-acts",
            kids !== null && "with-fold",
            arrival !== null && "arriving",
            needs && "needs-you",
            asking && "asking",
            glow && "glow",
            open && "active",
            selected && "selected",
            pressing && "pressing",
            session.moving && "moving",
            marked && "marked-unread",
            finished && "unseen",
            shownChips.length > 0 && "with-chips",
            project && "with-details",
        ];

        return html`<div
            class=${kind.filter(Boolean).join(" ")}
            data-part="session-row"
            data-state=${session.state}
            data-id=${id}
            data-linked-depth=${depth > 0 ? depth : undefined}
            style=${rowStyle({ arrival, depth, kids, trouble, chevron: canExpand, acts: buttons.length })}
            onKeyDown=${asking ? closeReview : undefined}
        >
            <${Branches} branches=${branches} />
            <button
                class=${`session ${session.chat ? "unread" : ""}`}
                data-part="session-button"
                aria-current=${open ? "page" : undefined}
                aria-describedby=${`${draftId} ${aboutId}`}
                title=${tip}
                ...${press}
            >
                <span class="session-mark">
                    ${
                        selected
                            ? html`<span
                                  class="state-check"
                                  role="img"
                                  aria-label=${label ? `Selected, ${label}` : "Selected"}
                              >
                                  <${Icon} name="check" size=${9} />
                              </span>`
                            : html`<span
                                  class=${`state-mark ${mark.shape}`}
                                  data-part="session-mark"
                                  style=${`--folder:${session.color}`}
                                  role=${label ? "img" : undefined}
                                  aria-label=${label || undefined}
                                  aria-hidden=${label ? undefined : "true"}
                              ></span>`
                    }
                </span>
                <span
                    class=${`session-title ${second ? "with-hit" : ""} ${details ? "with-context" : ""} ${crumb ? "with-crumb" : ""}`}
                    data-project=${project ? session.folder : undefined}
                >
                    ${
                        second
                            ? html`<span class="session-name">${name}</span>
                                  <span class="session-hit">
                                      ${markedText(html, [details, hit].filter(Boolean).join(" · "), needle)}
                                  </span>`
                            : crumb
                              ? html`<span class="session-name">${name}</span>
                                    <span
                                        class="session-hit session-crumb"
                                        data-part="session-crumb"
                                    >
                                        ${crumb}
                                    </span>`
                              : name
                    }
                </span>
                <span class="session-side">
                    ${extras.map(
                        ({ id: extra, Component }) =>
                            Component && html`<${Component} key=${extra} session=${session} />`,
                    )}
                    ${
                        fork &&
                        html`<span
                            class=${`session-fork ${live > 0 ? "" : "failed"}`}
                            title=${subagentsTip(agents)}
                        >
                            <${Icon} name="fork" size=${10} />${live > 0 ? live : agents.failed}
                        </span>`
                    }
                    ${
                        session.background > 0 &&
                        html`<span
                            class="session-background"
                            title=${`${session.background} ${session.background === 1 ? "command runs" : "commands run"} in the background`}
                        >
                            <${Icon} name="terminal" size=${10} />${session.background}
                        </span>`
                    }
                    ${!needs && !fork && session.person && html`<${Person} id=${id} />`}
                    ${
                        !needs &&
                        (session.chat || marked) &&
                        !status?.showsUnread &&
                        html`<span
                            class="unread-dot"
                            title=${marked ? "Marked unread" : "New chat messages"}
                        ></span>`
                    }
                    ${
                        until &&
                        html`<span
                            class="session-limit"
                            data-part="session-limit"
                            title=${`Next try at ${until}`}
                        >
                            <${Icon} name="clock" size=${10} />${until}
                        </span>`
                    }
                    ${
                        status &&
                        html`<span
                            class=${`session-status ${status.alert ? "failed" : status.indicated ? "indicated" : ""}`}
                            title=${at}
                            aria-hidden="true"
                            >${status.text}</span
                        >`
                    }
                    ${!until && !status && html`<span class="session-time" title=${at}>${ago}</span>`}
                    ${number !== undefined && html`<kbd class="session-num">${number + 1}</kbd>`}
                    ${
                        kids !== null &&
                        html`<span class="fold-gap" aria-hidden="true">
                            ${familyCount(kids, trouble, canExpand)}
                        </span>`
                    }
                </span>
            </button>
            <span id=${aboutId} hidden>${about}</span>
            ${
                kids !== null &&
                html`<${FamilyButton}
                    id=${id}
                    kids=${kids}
                    trouble=${trouble}
                    expanded=${familyExpanded}
                    onToggle=${canExpand ? on.toggleFamily : null}
                />`
            }
            ${shownChips.length > 0 && html`<${Chips} chips=${shownChips} press=${press} />`}
            ${
                buttons.length > 0 &&
                html`<span class="session-actions" data-part="session-actions">
                    ${buttons.map(
                        (action) =>
                            html`<button
                                key=${action.key}
                                type="button"
                                class="session-act"
                                data-part="session-action"
                                title=${action.title}
                                aria-label=${action.title}
                                onClick=${() => action.run([id])}
                            >
                                <${Icon} path=${action.iconPath} size=${14} />
                            </button>`,
                    )}
                </span>`
            }
            ${
                need === "ask" &&
                html`<${Ask}
                    id=${id}
                    open=${asking}
                    showFolder=${!details}
                    onToggle=${() => on.review(id)}
                    onAnswered=${({ more }) => on.answered(id, more)}
                />`
            }
            ${
                need === "ask" &&
                session.waits.calls === 0 &&
                session.waits.card &&
                html`<span class="session-quick" data-part="session-quick">
                    <button
                        class="quick-pill attn"
                        data-part="session-card"
                        title="Open the card Pi waits on"
                        onClick=${() => app().openCard(id)}
                    >
                        Open
                    </button>
                </span>`
            }
            ${
                need !== null &&
                need !== "ask" &&
                session.dismissible &&
                html`<span class="session-quick" data-part="session-quick">
                    <button
                        class="quick-pill dismiss"
                        data-part="session-dismiss"
                        title=${`Dismiss: ${why}`}
                        aria-label=${`Dismiss: ${why}`}
                        onClick=${() => app().dismiss([id])}
                    >
                        <${Icon} name="close" size=${12} /><span>Dismiss</span>
                    </button>
                </span>`
            }
        </div>`;
    }

    return { SessionRow, LeadRow, MoreRow };
}
