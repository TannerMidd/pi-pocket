// The welcome beside the session list: the ways to begin, the sessions to jump back in, and this Pi Pocket at a glance.
import { attentionOf, countSessions, summaryOf } from "./sessions.js";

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
const COLORS = ["red", "yellow", "green", "cyan", "blue", "magenta", "accent", "fg"];
const GUARD = { on: "Lancet Guard on", off: "off", failed: "failed to load" };

/** As many sessions as Alt and a digit open. The first few open with the digit alone too, while Home shows. */
const ROWS = 9;
const BARE_DIGITS = 5;

export function createWelcome(pocket, { home, useHome, useMinute, Keys }) {
    const { html, Icon, useLayoutEffect, useRef } = pocket;

    /** The digits beside the sessions open them. Only where they show: on a narrow screen a digit must do nothing. */
    function useDigits(screen, open) {
        const latest = useRef(open);

        latest.current = open;

        // As soon as they show.
        useLayoutEffect(() => {
            const onKey = (event) => {
                const index = Number(event.key) - 1;

                if (
                    event.defaultPrevented ||
                    event.altKey ||
                    event.ctrlKey ||
                    event.metaKey ||
                    !(index >= 0 && index < BARE_DIGITS) ||
                    event.target?.closest?.("input, textarea, select, [contenteditable]") ||
                    !home().keysFree() ||
                    !(
                        screen.current?.checkVisibility?.() ??
                        screen.current?.getClientRects().length > 0
                    )
                ) {
                    return;
                }

                const id = home().order()[index];

                if (id !== undefined) {
                    event.preventDefault();
                    latest.current(id);
                }
            };

            addEventListener("keydown", onKey);

            return () => removeEventListener("keydown", onKey);
        }, []);
    }

    function ResumeRow({ id, title, digit, showFolder, onOpen }) {
        const { Draft, row } = home();
        const shown = row(id);

        if (shown === null) {
            return null;
        }

        const { mark, color, status, age, folder, source, path } = shown;
        const draftId = `home-draft-${id}`;
        const alt = `Alt+${digit}`;
        const bare = digit <= BARE_DIGITS;
        const shortcut = bare ? `${digit} or ${alt}` : alt;

        return html`<button
            class=${`splash-row ${showFolder ? "" : "no-folder"}`}
            data-part="home-recent-row"
            aria-keyshortcuts=${bare ? `${digit} ${alt}` : alt}
            aria-describedby=${draftId}
            title=${`${title} · ${shortcut}${path === null ? "" : `\n${path}`}`}
            onClick=${() => onOpen(id)}
        >
            <span class="splash-key" data-part="home-recent-key">${bare ? digit : alt}</span>
            <span
                class=${`state-mark ${mark}`}
                data-part="session-mark"
                style=${`--folder:${color}`}
                aria-hidden="true"
            ></span>
            ${
                showFolder &&
                html`<span class="splash-folder">
                    ${source === null ? folder : `${source} ⎇ ${folder}`}
                </span>`
            }
            <span class="splash-name">
                <span class="splash-title">${title}</span>
                <${Draft} id=${id} labelId=${draftId} />
            </span>
            <span class="splash-meta">
                ${
                    status &&
                    html`<span class=${`splash-status ${status.alert ? "failed" : ""}`}>
                        ${status.text}
                    </span>`
                }
                <span class="splash-time">${age}</span>
            </span>
        </button>`;
    }

    /** Where a new session starts, on its button: the workspace, or the folder when it is short. */
    function Start({ facts: { start, workspace, grouped }, primary }) {
        const project = workspace?.name ?? (start.path.length > 10 ? start.name : start.path);

        return html`<button
            class=${`button ${primary ? "primary" : ""}`}
            data-start="home"
            title=${workspace ? `New session in ${workspace.name}` : `Choose a folder · Default: ${start.path}`}
            onClick=${() => home().start()}
        >
            <${Icon} name="plus" size=${16} /> New session
            ${(workspace || !grouped) && html`<span class=${`splash-start ${workspace ? "of-workspace" : ""}`}>${project}</span>`}
            <${Keys} keys="Alt N" />
        </button>`;
    }

    function Actions({ facts, needsProvider, onLauncher }) {
        return html`<div class="splash-actions" data-part="home-actions">
            ${
                needsProvider &&
                html`<button class="button primary" onClick=${() => home().providers()}>
                    <${Icon} name="key" size=${16} /> Sign in to a provider
                </button>`
            }
            ${facts.canStart && html`<${Start} facts=${facts} primary=${!needsProvider} />`}
            <button
                class="button splash-launcher"
                title="Launcher: find a session or command"
                onClick=${onLauncher}
            >
                <${Icon} name="command" size=${16} />
                <span class="launcher-label">Launcher</span>
                <span class="launcher-purpose">
                    ${needsProvider ? "Launcher" : "Find a session or command"}
                </span>
                <${Keys} keys="Mod K" />
            </button>
            <button class="button" onClick=${() => home().appearance()}>
                <${Icon} name="palette" size=${16} /> Appearance
            </button>
        </div>`;
    }

    const WorkspaceName = ({ name, letter, color }) =>
        html`<span class="workspace-mark" style=${`--folder:${color}`} aria-hidden="true"
                >${letter ?? html`<${Icon} name="folder" size=${11} />`}</span
            ><span class="workspace-heading-name">${name}</span>`;

    function Recent({ sessions, workspace, counts, onOpen }) {
        const attention = attentionOf(counts);
        const links = [
            ["attention", "Needs attention", counts.requests + counts.failures],
            ["work", "Pinned & working", counts.pinnedOrWorking],
            ["all", "All sessions", counts.all],
        ];

        return html`<div class="splash-recent" data-part="home-recent">
            <div class="splash-heading">
                <h2 data-part="home-heading">
                    ${workspace ? html`<${WorkspaceName} ...${workspace} />` : "Jump back in"}
                </h2>
                <div class="splash-links">
                    ${(workspace ? [] : links).map(
                        ([scope, label, count]) =>
                            count > 0 &&
                            html`<button
                                key=${scope}
                                class="splash-link"
                                data-family-open=${"home-" + scope}
                                onClick=${(event) => home().index(scope, event.currentTarget)}
                            >
                                ${label}
                                <span>${count}</span>
                                ${scope === "attention" && html`<small>${attention}</small>`}
                                <${Icon} name="chevron" size=${14} />
                            </button>`,
                    )}
                </div>
            </div>
            ${sessions.length === 0 && html`<p class="splash-none">No sessions yet</p>`}
            ${sessions.map(
                ({ id, title }, index) =>
                    html`<${ResumeRow}
                        key=${id}
                        id=${id}
                        title=${title ?? "New session"}
                        digit=${index + 1}
                        showFolder=${workspace?.folders !== 1}
                        onOpen=${onOpen}
                    />`,
            )}
        </div>`;
    }

    function Facts({ me, facts, summary }) {
        const rows = [
            ["you", `${me?.name ?? "?"} (${me?.role ?? "?"})`],
            facts.guard && ["guard", GUARD[facts.guard]],
            ["sessions", summary],
            ["models", String(facts.models)],
            ["theme", facts.look],
            [
                "layout",
                `${facts.tiled ? "tiled windows" : "flat"}, sidebar ${facts.folded ? "folded" : "open"}`,
            ],
        ].filter(Boolean);

        return html`<div class="fetch" data-part="home-facts">
            <pre class="fetch-logo" data-part="home-logo" aria-hidden="true">${LOGO}</pre>
            <div class="fetch-info">
                <div class="fetch-title" data-part="home-title">
                    <b>${(me?.name ?? "you").toLowerCase().replace(/\s+/g, "-")}</b>@<b
                        >pi-pocket</b
                    >
                </div>
                ${rows.map(
                    ([key, value]) =>
                        html`<dl key=${key} class="fetch-row" data-part="home-fact">
                            <dt>${key}</dt>
                            <dd title=${value}>${value}</dd>
                        </dl>`,
                )}
                <div class="fetch-colors" data-part="home-colors" aria-hidden="true">
                    ${COLORS.map(
                        (name) =>
                            html`<span
                                key=${name}
                                data-part="home-color"
                                style=${`background:var(--o-${name})`}
                            ></span>`,
                    )}
                </div>
            </div>
        </div>`;
    }

    return function Welcome({ model: { sessions, loaded }, actions }) {
        const facts = useHome();
        const screen = useRef(null);
        const me = pocket.me();
        const counts = countSessions(sessions, home().work);
        const byId = new Map(sessions.map((session) => [session.id, session]));
        const recent = home()
            .order()
            .slice(0, ROWS)
            .map((id) => byId.get(id))
            .filter(Boolean);
        const needsProvider = facts.models === 0 && me?.role === "owner";

        useMinute();
        useDigits(screen, actions.open);

        return html`<div class="splash" data-part="home" ref=${screen}>
            <button
                class="icon-button splash-menu navigation-trigger"
                data-part="home-menu"
                aria-label="Menu"
                title="Menu"
                aria-expanded=${facts.menuOpen}
                onClick=${() => home().menu()}
            >
                <${Icon} name="sidebar" size=${16} /><span>Menu</span>
            </button>
            <${Actions}
                facts=${facts}
                needsProvider=${needsProvider}
                onLauncher=${() => actions.launcher()}
            />
            ${
                (recent.length > 0 || facts.workspace) &&
                html`<${Recent}
                    sessions=${recent}
                    workspace=${facts.workspace}
                    counts=${counts}
                    onOpen=${(id) => actions.open(id)}
                />`
            }
            <${Facts} me=${me} facts=${facts} summary=${loaded ? summaryOf(counts) : "Loading…"} />
        </div>`;
    };
}
