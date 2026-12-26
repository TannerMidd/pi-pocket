// The wide home screen, shown beside the session list when no session is open.

import { folderColor } from "./avatar.js";
import { useEffect, useRef } from "preact/hooks";
import { guardShown } from "./features.js";
import { finishedUnseen } from "./seen.js";
import { DraftLabel } from "./session-draft.js";
import { atWork } from "./session-tree.js";
import { needOf, sessionAge, sessionMark, sessionStatus } from "./sessions.js";
import { nameOf } from "./sheets/paths.js";
import {
    canSteer,
    collab,
    isUnread,
    navigate,
    openFamily,
    openSheet,
    scoped,
    sessionUnread,
    store,
    toggleNavigation,
    workspaceOrder,
} from "./store.js";
import { lookLabel, prefs } from "./theme.js";
import { html, Icon, Keys, shortPath, useMinute } from "./ui.js";
import { currentWorkspace, startInWorkspace, WorkspaceMark, workspacesOn } from "./workspaces.js";

const LOGO = [
    "▗▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▖",
    "▝▀▀▀▜██▀▀▀▀▀▀██▛▀▀▀▘",
    "    ▐██      ██▌   ",
    "    ▐██      ██▌   ",
    "    ▐██      ██▌   ",
    "    ▐██      ██▌   ",
    "   ▗██▘      ▝██▄▖ ",
    "  ▝▀▀          ▀▀▀▘",
].join("\n");

// The first five also open without Alt. The rest use the same Alt shortcuts as the rail.
const BARE_DIGITS = 5;

function ResumeRow({ session, digit, showFolder }) {
    const { server, me } = store.state;
    const mark = sessionMark(session);
    const unseen = finishedUnseen(session);
    const status = sessionStatus(session, {
        mark,
        unseen,
        marked: isUnread(session.id),
        unread: collab() && sessionUnread(session),
    });
    const title = session.title ?? "New session";
    const path = shortPath(session.cwd, server?.home);
    const folder = path.startsWith("sandbox:") ? path : nameOf(session.cwd, server?.home);
    const source = me?.role === "owner" && session.worktree?.source;
    const draftId = `home-draft-${session.id}`;
    const alt = `Alt+${digit}`;
    const bare = digit <= BARE_DIGITS;
    const shortcut = bare ? `${digit} or ${alt}` : alt;

    return html`<button
        class=${`splash-row ${showFolder ? "" : "no-folder"}`}
        data-part="home-recent-row"
        aria-keyshortcuts=${bare ? `${digit} ${alt}` : alt}
        aria-describedby=${draftId}
        title=${`${title} · ${shortcut}${me?.role === "owner" ? `\n${path}` : ""}`}
        onClick=${() => navigate(session.id)}
    >
        <span class="splash-key" data-part="home-recent-key">${bare ? digit : alt}</span>
        <span
            class=${`state-mark ${mark.shape}`}
            data-part="session-mark"
            style=${`--folder:${folderColor(session.cwd)}`}
            aria-hidden="true"
        ></span>
        ${
            showFolder &&
            html`<span class="splash-folder">
                ${source ? `${nameOf(source, server?.home)} ⎇ ${folder}` : folder}
            </span>`
        }
        <span class="splash-name">
            <span class="splash-title">${title}</span>
            <${DraftLabel} session=${session} labelId=${draftId} />
        </span>
        <span class="splash-meta">
            ${
                status &&
                html`<span class=${`splash-status ${status.alert ? "failed" : ""}`}>
                    ${status.text}
                </span>`
            }
            <span class="splash-time">${sessionAge(session, unseen)}</span>
        </span>
    </button>`;
}

export function Splash() {
    const { me, sessions, sessionsLoaded, models, server, guard } = store.state;
    const p = prefs();
    const current = sessions.filter((session) => !session.archived);
    const pinned = new Set(store.state.pinned);
    let working = 0;
    let waiting = 0;
    let pinnedOrWorking = 0;
    let requests = 0;
    let failures = 0;

    for (const session of current) {
        const { shape } = sessionMark(session);
        const need = needOf(session);

        if (pinned.has(session.id) || atWork(session)) {
            pinnedOrWorking++;
        }

        if (need === "ask") {
            requests++;
        } else if (need) {
            failures++;
        }

        if (shape === "waiting" || shape === "limited") {
            waiting++;
        } else if (shape === "working" || session.background > (session.backgroundQueued ?? 0)) {
            working++;
        } else if (session.background > 0) {
            // Only queued commands remain.
            waiting++;
        }
    }

    const summary = [
        String(current.length),
        working && `${working} working`,
        waiting && `${waiting} waiting`,
    ]
        .filter(Boolean)
        .join(" · ");
    const workspace = currentWorkspace();
    const start = shortPath(workspace?.folders[0] ?? server?.defaultCwd, server?.home) || "~";
    const project = workspace?.name ?? (start.length > 10 ? nameOf(start) : start);
    const recent = workspaceOrder().slice(0, 9);
    const splash = useRef(null);
    const canStart = canSteer() && !scoped();

    useMinute();

    // The keys beside Jump back in: a digit opens its session, as Alt and the digit does anywhere. Only where they
    // show: on a narrow screen the home screen is hidden, and a digit there must do nothing.
    useEffect(() => {
        const onKey = (event) => {
            const target = event.target;
            const index = Number(event.key) - 1;

            if (
                event.defaultPrevented ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                !(index >= 0 && index < BARE_DIGITS) ||
                target?.closest?.("input, textarea, select, [contenteditable]") ||
                store.state.sheet ||
                store.state.launcher ||
                !(
                    splash.current?.checkVisibility?.() ??
                    splash.current?.getClientRects().length > 0
                )
            ) {
                return;
            }

            const session = workspaceOrder()[index];

            if (session) {
                event.preventDefault();
                navigate(session.id);
            }
        };

        addEventListener("keydown", onKey);

        return () => removeEventListener("keydown", onKey);
    }, []);
    const rows = [
        ["you", `${me?.name ?? "?"} (${me?.role ?? "?"})`],
        guardShown() && [
            "guard",
            guard?.enabled
                ? guard.available === false
                    ? "failed to load"
                    : "Lancet Guard on"
                : "off",
        ],
        ["sessions", sessionsLoaded ? summary : "Loading…"],
        ["models", String(models.length)],
        ["theme", lookLabel()],
        [
            "layout",
            `${p.tiling ? "tiled windows" : "flat"}, sidebar ${p.sidebar === "rail" ? "folded" : "open"}`,
        ],
    ].filter(Boolean);
    const colors = [
        "--o-red",
        "--o-yellow",
        "--o-green",
        "--o-cyan",
        "--o-blue",
        "--o-magenta",
        "--o-accent",
        "--o-fg",
    ];
    const needsProvider = models.length === 0 && me?.role === "owner";
    const attention = [requests && `${requests} waiting`, failures && `${failures} failed`]
        .filter(Boolean)
        .join(" · ");
    const links = [
        ["attention", "Needs attention", requests + failures],
        ["work", "Pinned & working", pinnedOrWorking],
        ["all", "All sessions", current.length],
    ];

    return html`<div class="splash" data-part="home" ref=${splash}>
        <button
            class="icon-button splash-menu navigation-trigger"
            data-part="home-menu"
            aria-label="Menu"
            title="Menu"
            aria-expanded=${store.state.sheet?.type === "menu" && !store.state.sheet.section}
            onClick=${() => toggleNavigation({ type: "menu" })}
        >
            <${Icon} name="sidebar" size=${16} /><span>Menu</span>
        </button>
        <div class="splash-actions" data-part="home-actions">
            ${
                needsProvider &&
                html`<button
                    class="button primary"
                    onClick=${() => openSheet({ type: "providers" })}
                >
                    <${Icon} name="key" size=${16} /> Sign in to a provider
                </button>`
            }
            ${
                canStart &&
                html`<button
                    class=${`button ${needsProvider ? "" : "primary"}`}
                    data-start="home"
                    title=${workspace ? `New session in ${workspace.name}` : `Choose a folder · Default: ${start}`}
                    onClick=${() =>
                        workspace
                            ? startInWorkspace(workspace, '[data-start="home"]')
                            : openSheet({ type: "cwd", mode: "new" })}
                >
                    <${Icon} name="plus" size=${16} /> New session
                    ${(workspace || !workspacesOn()) && html`<span class=${`splash-start ${workspace ? "of-workspace" : ""}`}>${project}</span>`}
                    <${Keys} keys="Alt N" />
                </button>`
            }
            <button
                class="button splash-launcher"
                title="Launcher: find a session or command"
                onClick=${() => store.set({ launcher: true })}
            >
                <${Icon} name="command" size=${16} />
                <span class="launcher-label">Launcher</span>
                <span class="launcher-purpose">
                    ${needsProvider ? "Launcher" : "Find a session or command"}
                </span>
                <${Keys} keys="Mod K" />
            </button>
            <button class="button" onClick=${() => openSheet({ type: "appearance" })}>
                <${Icon} name="palette" size=${16} /> Appearance
            </button>
        </div>
        ${
            (recent.length > 0 || workspace) &&
            html`<div class="splash-recent" data-part="home-recent">
                <div class="splash-heading">
                    <h2 data-part="home-heading">
                        ${workspace ? html`<${WorkspaceMark} item=${workspace} /><span class="workspace-heading-name">${workspace.name}</span>` : "Jump back in"}
                    </h2>
                    <div class="splash-links">
                        ${(workspace ? [] : links).map(
                            ([scope, label, count]) =>
                                count > 0 &&
                                html`<button
                                    key=${scope}
                                    class="splash-link"
                                    data-family-open=${"home-" + scope}
                                    onClick=${(event) => openFamily(scope, "", event.currentTarget)}
                                >
                                    ${label}
                                    <span>${count}</span>
                                    ${scope === "attention" && html`<small>${attention}</small>`}
                                    <${Icon} name="chevron" size=${14} />
                                </button>`,
                        )}
                    </div>
                </div>
                ${recent.length === 0 && html`<p class="splash-none">No sessions yet</p>`}
                ${recent.map(
                    (session, index) => html`<${ResumeRow}
                        key=${session.id}
                        session=${session}
                        digit=${index + 1}
                        showFolder=${workspace?.folders.length !== 1}
                    />`,
                )}
            </div>`
        }
        <div class="fetch" data-part="home-facts">
            <pre class="fetch-logo" data-part="home-logo" aria-hidden="true">${LOGO}</pre>
            <div class="fetch-info">
                <div class="fetch-title" data-part="home-title">
                    <b>${(me?.name ?? "you").toLowerCase().replace(/\s+/g, "-")}</b>@<b>pi-pocket</b>
                </div>
                ${rows.map(
                    ([key, value]) => html`<dl class="fetch-row" data-part="home-fact">
                        <dt>${key}</dt>
                        <dd title=${value}>${value}</dd>
                    </dl>`,
                )}
                <div class="fetch-colors" data-part="home-colors" aria-hidden="true">
                    ${colors.map(
                        (name) =>
                            html`<span data-part="home-color" style=${`background:var(${name})`}></span>`,
                    )}
                </div>
            </div>
        </div>
    </div>`;
}
