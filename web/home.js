// The wide home screen, shown beside the session list when no session is open.

import { folderColor } from "./avatar.js";
import { useEffect, useRef } from "preact/hooks";
import { finishedUnseen } from "./seen.js";
import { needOf, sessionMark } from "./sessions.js";
import { nameOf } from "./sheets/paths.js";
import {
    canSteer,
    navigate,
    openSheet,
    scoped,
    store,
    toggleNavigation,
    workspaceOrder,
} from "./store.js";
import { lookLabel, prefs } from "./theme.js";
import { html, Icon, Keys, shortPath, timeAgo, useMinute } from "./ui.js";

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

function resumeStatus(session, mark) {
    if (session.waiting) {
        if (!canSteer()) {
            return "Waiting";
        }

        if (session.approval) {
            return session.approval.form ? "Needs an answer" : "Needs approval";
        }

        return "Needs input";
    }

    if (needOf(session) === "agents") {
        return "Subagent failed";
    }

    if (mark.shape.startsWith("failed")) {
        return "Failed";
    }

    if (mark.shape === "fresh") {
        return finishedUnseen(session) ? (session.stopped ? "Stopped" : "Finished") : "Unread";
    }

    if (mark.shape === "working" || (!mark.label && session.background > 0)) {
        return "Working";
    }

    return mark.label;
}

function ResumeRow({ session, digit }) {
    const { server, me } = store.state;
    const mark = sessionMark(session);
    const status = resumeStatus(session, mark);
    const title = session.title ?? "New session";
    const path = shortPath(session.cwd, server?.home);
    const folder = path.startsWith("sandbox:") ? path : nameOf(session.cwd, server?.home);
    const source = me?.role === "owner" && session.worktree?.source;
    const alt = digit > BARE_DIGITS;

    return html`<button
        class="splash-row"
        data-part="home-recent-row"
        aria-keyshortcuts=${alt ? `Alt+${digit}` : String(digit)}
        title=${me?.role === "owner" ? `${title}\n${path}` : title}
        onClick=${() => navigate(session.id)}
    >
        <span class="splash-key" data-part="home-recent-key">${alt ? `Alt ${digit}` : digit}</span>
        <span
            class=${`state-mark ${mark.shape}`}
            data-part="session-mark"
            style=${`--folder:${folderColor(session.cwd)}`}
            aria-hidden="true"
        ></span>
        <span class="splash-session">
            <span class="splash-title">${title}</span>
            <span class="splash-folder">
                ${source ? `worktree of ${nameOf(source, server?.home)} · ${folder}` : folder}
            </span>
        </span>
        <span class="splash-meta">
            ${status && html`<span class="splash-status">${status}</span>`}
            ${timeAgo(session.updatedAt)}
        </span>
    </button>`;
}

/** The home screen on wide screens: what fastfetch shows for a machine, for this Pi Pocket. */
export function Splash() {
    const { me, sessions, models, server, guard } = store.state;
    const p = prefs();
    const busy = sessions.filter(
        (session) => session.busy && !session.archived && !session.waiting && !session.limited,
    ).length;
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
        [
            "guard",
            guard?.enabled
                ? guard.available === false
                    ? "failed to load"
                    : "Lancet Guard on"
                : "off",
        ],
        [
            "sessions",
            `${sessions.filter((session) => !session.archived).length}${busy > 0 ? `, ${busy} running` : ""}`,
        ],
        ["models", String(models.length)],
        ["theme", lookLabel()],
        [
            "layout",
            `${p.tiling ? "tiled windows" : "flat"}, sidebar ${p.sidebar === "rail" ? "folded" : "open"}`,
        ],
        ...(canStart ? [["start in", shortPath(server?.defaultCwd, server?.home) || "~"]] : []),
    ];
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
                    onClick=${() => openSheet({ type: "cwd", mode: "new" })}
                >
                    <${Icon} name="plus" size=${16} /> New session <${Keys} keys="Alt N" />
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
            recent.length > 0 &&
            html`<div class="splash-recent" data-part="home-recent">
                <h2 class="splash-heading" data-part="home-heading">Jump back in</h2>
                ${recent.map(
                    (session, index) => html`<${ResumeRow}
                        key=${session.id}
                        session=${session}
                        digit=${index + 1}
                    />`,
                )}
            </div>`
        }
    </div>`;
}
