// Pi Pocket web app. No build step: edit a file under web/ and every open browser reloads.
import { render } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
    AssistantHost,
    assistantEnabled,
    closeAssistant,
    handleAssistantBlur,
    handleAssistantKeyDown,
    handleAssistantKeyUp,
    isAssistantOpen,
    isAssistantShortcut,
    openAssistant,
} from "./assistant-mode.js";
import { folderColor } from "./avatar.js";
import { canGoBack, goBack, replaceAddress, startHistory, useBack } from "./back.js";
import { BrowserButton, BrowserPanel } from "./browser-panel.js";
import { browserAvailable, setBrowserOpen, toggleBrowser } from "./browser.js";
import { PeopleButton, PeoplePanel } from "./chat.js";
import { Composer, openingByAlt, shortModel, StatusLine } from "./composer.js";
import { useChanges } from "./diff.js";
import {
    FilesButton,
    FilesPanel,
    filesAvailable,
    setFilesOpen,
    toggleFilesByKey,
} from "./files-panel.js";
import { closeExtPanel, ExtensionPage, ExtensionPanel, extPanelShown } from "./extension-ui.js";
import { startEdgeBack, startSwipes, useDragToClose } from "./gestures.js";
import { Splash } from "./home.js";
import { Launcher, launchSession } from "./launcher.js";
import "./embedder.js";
import "./window-controls.js";
import { registerWorker, syncPushSubscription, updateBadge } from "./notify.js";
import {
    PEEK_WIDE,
    PeekHost,
    PeeksButton,
    PeekStrip,
    peekTiles,
    peeksWanted,
    togglePeeks,
} from "./peeks.js";
import {
    closePip,
    openPip,
    PipBoardBox,
    PipHost,
    pipAvailable,
    pipBoard,
    togglePip,
} from "./pip.js";
import { LinkedSessions } from "./linked-sessions.js";
import { Drawer, RailNav, ResizeHandle, SessionList, toSessions } from "./sessions.js";
import { SessionTabs } from "./session-tabs.js";
// Loaded for what it does: it gives replies' Markdown the component for pages, images, and diffs in code blocks.
import "./rich.js";
import { takeShare } from "./share.js";
import { QuoteReplyButton } from "./quote-reply.js";
import { PinnedRailShortcuts } from "./rail-pins.js";
import { isRailNavigation, Sheets, SidebarNavigation } from "./sheets.js";
import { defineItem, slotItems } from "./slots.js";
import { branchAvailable, headLabel } from "./sheets/branch.js";
import { nameOf } from "./sheets/paths.js";
import { SignIn } from "./signin.js";
import { openSubagents } from "./subagents.js";
import { RunningBoard } from "./running-board.js";
import { SubagentsBoard } from "./subagents-board.js";
import {
    actions,
    attempt,
    canSteer,
    dismiss,
    filesShown,
    holdNotice,
    navigate,
    navigateUp,
    notify,
    openId,
    openSheet,
    panelsBeside,
    peopleDocked,
    scoped,
    start,
    store,
    toggleNavigation,
    viewSynced,
    workspaceOrder,
} from "./store.js";
import { prefs, setPrefs, startTheme, thinkingName, toggleThinking } from "./theme.js";
import {
    MORE_H,
    noticeLeft,
    noticeOrder,
    noticesThatFit,
    NOTICES_SHOWN,
    NOTICES_SHOWN_PHONE,
    placeNotices,
} from "./notices.js";
import { Transcript } from "./transcript.js";
import { useOpeningAsk } from "./transcript-approvals.js";
import {
    APPLE,
    Boot,
    BOTTOM_SHEETS,
    html,
    Icon,
    iconPath,
    modelLabel,
    shortPath,
    useEdge,
    usePresence,
    WIDE,
} from "./ui.js";
import { toggleDictation } from "./voice.js";

/** What changed in the session's folder: lines added and removed, and how many files. It opens Changes. */
function ChangesButton() {
    const { changes } = useChanges();
    // Outside a repository Pi's edits are all there is to review (in one, they are what was committed since).
    const files = [...(changes?.files ?? []), ...(changes?.repo ? [] : (changes?.piOnly ?? []))];

    if (files.length === 0) {
        return null;
    }

    // Git counts the lines of changed files, not of new or binary ones: each side shows when it has some.
    const added = files.reduce((sum, file) => sum + (file.added ?? 0), 0);
    const removed = files.reduce((sum, file) => sum + (file.removed ?? 0), 0);
    const lines = added > 0 || removed > 0;
    const count = files.length + (changes.more ?? 0);
    const counted = `${count} ${count === 1 ? "file" : "files"}`;

    return html`<button
        class="changes-button"
        title="Uncommitted changes in this session's folder"
        aria-label=${`Changes: ${counted}${lines ? `, ${added} lines added and ${removed} removed` : ""}`}
        onClick=${() => setFilesOpen(true, "changes")}
    >
        ${added > 0 && html`<span class="added">+${added}</span>`}
        ${removed > 0 && html`<span class="removed">−${removed}</span>`}
        <span class=${lines ? "changes-files" : ""}>
            ${counted}<span class="changes-caption"> changed</span>
        </span>
    </button>`;
}

// The top bar's buttons after the title: the app's own items of the `topbar` slot (slots.js), which a person can hide
// and reorder in Appearance, with extensions' between them. The menu stays last.
defineItem("topbar", {
    id: "core:subagents",
    label: "Subagents working",
    order: 100,
    render() {
        const subagents = store.state.view.subagents ?? [];
        const waiting = subagents.filter((agent) => agent.waiting).length;
        const busy = subagents.filter((agent) => agent.busy || agent.waiting).length;

        return (
            busy > 0 &&
            html`<button
                class=${`icon-button badge-host ${waiting > 0 ? "subagents-waiting" : ""}`}
                aria-label=${
                    waiting > 0
                        ? `Subagents: ${waiting} needs approval, ${busy} active`
                        : `Subagents: ${busy} working`
                }
                title=${waiting > 0 ? "Subagents waiting for approval" : "Subagents working"}
                onClick=${openSubagents}
            >
                <span class=${`pulse ${waiting > 0 ? "warn" : ""}`}></span>
                <span class="count">${busy}</span>
                ${waiting > 0 && html`<span class="badge warn">${waiting}</span>`}
            </button>`
        );
    },
});
defineItem("topbar", {
    id: "core:changes",
    label: "Changes",
    order: 200,
    render: () => filesAvailable() && html`<${ChangesButton} key=${store.state.conversationId} />`,
});
defineItem("topbar", {
    id: "core:peeks",
    label: "Peek tiles",
    order: 300,
    render: () => html`<${PeeksButton} />`,
});
defineItem("topbar", {
    id: "core:files",
    label: "Files",
    order: 400,
    render: () => html`<${FilesButton} />`,
});
defineItem("topbar", {
    id: "core:browser",
    label: "Browser",
    order: 500,
    render: () => html`<${BrowserButton} />`,
});
defineItem("topbar", {
    id: "core:artifacts",
    label: "Artifacts",
    order: 600,
    render() {
        const artifacts = store.state.view.artifacts?.length ?? 0;

        return html`<button
            class=${`icon-button badge-host ${artifacts > 0 ? "quiet-phone" : "quiet"}`}
            aria-label="Artifacts"
            title="Artifacts"
            onClick=${() => openSheet({ type: "artifacts" })}
        >
            <${Icon} name="artifact" />
            ${artifacts > 0 && html`<span class="badge">${artifacts}</span>`}
        </button>`;
    },
});
defineItem("topbar", {
    id: "core:people",
    label: "People",
    order: 700,
    render: () => html`<${PeopleButton} />`,
});
defineItem("topbar", {
    id: "core:menu",
    label: "Menu",
    order: 1000,
    fixed: true,
    render: () =>
        html`<button
            class="icon-button navigation-trigger"
            aria-label="Menu"
            title="Menu"
            aria-expanded=${store.state.sheet?.type === "menu" && !store.state.sheet.section}
            onClick=${() => toggleNavigation({ type: "menu" })}
        >
            <${Icon} name="more" size=${16} /><span>Menu</span>
        </button>`,
});

// PiP opened as a board (Appearance → PiP → Board): its × closes it, back to what was in the session's place.
defineItem("topbar", {
    id: "core:pip-close",
    label: "Close PiP",
    order: 1100,
    fixed: true,
    render: () =>
        pipBoard() &&
        html`<button
            class="icon-button"
            aria-label="Close PiP"
            title="Close PiP"
            onClick=${closePip}
        >
            <${Icon} name="close" />
        </button>`,
});

function Topbar() {
    const { view, server, me, sessions, conversationId, fromIndex } = store.state;
    const conversation = view.conversation;
    const cwd = view.agent?.cwd ?? conversation?.cwd;
    const sandboxMatch = String(cwd ?? "").match(/^gondolin:\/\/([^/]+)(?:\/(.*))?$/);
    const folder = sandboxMatch ? `sandbox · ${sandboxMatch[1]}` : cwd && nameOf(cwd, server?.home);
    const source = me?.role === "owner" && conversation?.worktree?.source;
    const branch = headLabel(view.branch) || conversation?.worktree?.branch;
    // The top bar draws with each update of the conversation, as an answer streams: the session list is looked
    // through again only when it changes.
    const { listed, waiting, forYou } = useMemo(() => {
        const others = sessions.filter(
            (session) => session.waiting && !session.archived && session.id !== conversationId,
        );

        return {
            listed: sessions.find((session) => session.id === conversationId)?.title,
            waiting: others.length,
            // Questions are personal. The list does not say which calls are owner-only or who can act on a card.
            forYou:
                me &&
                canSteer() &&
                others.every(
                    ({ approval }) =>
                        approval?.requestedBy !== undefined &&
                        (approval.form ? approval.requestedBy === me.id : me.role === "owner"),
                ),
        };
    }, [sessions, conversationId, me]);
    const back = waiting
        ? `Back to sessions, ${waiting} waiting${forYou ? " for you" : ""}`
        : "Back to sessions";
    const title = conversation?.title ?? listed ?? (store.state.missing ? "Not found" : "Loading…");
    // How far down it reaches: PiP's window on a short wide screen stops below its buttons.
    const edge = useEdge("--topbar-h", (rect) => rect.bottom);

    return html`<header class="topbar" data-part="topbar" ref=${edge}>
        <button
            class=${`icon-button badge-host topbar-back ${fromIndex ? "index-back" : ""}`}
            aria-label=${fromIndex ? "Back to results" : back}
            title=${fromIndex ? "Back to results" : "Sessions"}
            onClick=${fromIndex ? goBack : toSessions}
        >
            <${Icon} name="back" size=${22} />
            ${!fromIndex && waiting > 0 && html`<span class="badge warn">${waiting}</span>`}
        </button>
        <div class="title">
            <button
                class="title-open"
                aria-label=${`${title}${folder ? `, in ${folder}` : ""}: session menu`}
                title=${cwd ? `${title}\n${shortPath(cwd, server?.home)}\nSession menu` : "Session menu"}
                disabled=${!conversation || store.state.me == null}
                onClick=${() => toggleNavigation({ type: "menu" })}
            ></button>
            <span class="title-main" data-part="topbar-title" aria-hidden="true">${title}</span>
            <span class="title-sub" data-part="topbar-sub">
                ${
                    folder &&
                    html`<span
                        class="folder-mark"
                        style=${`--folder:${folderColor(cwd)}`}
                        aria-hidden="true"
                    ></span>`
                }
                ${
                    conversation?.kind === "subagent"
                        ? html`${
                              conversation.parent?.id
                                  ? html`<button
                                        class="title-folder title-parent"
                                        title=${`Back to ${conversation.parent.title ?? "parent session"}`}
                                        onClick=${() => navigateUp(conversation.parent.id)}
                                    >
                                        subagent of ${conversation.parent.title ?? "?"}
                                    </button>`
                                  : html`<span class="title-folder title-parent">
                                        subagent of ${conversation.parent?.title ?? "?"}
                                    </span>`
                          }
                          <button
                              class="title-model"
                              aria-label=${`Model: ${modelLabel(view.agent)}: change it`}
                              title=${`Model: ${modelLabel(view.agent)}`}
                              onClick=${() => openSheet({ type: "model" })}
                          >
                              <span class="title-model-name">${shortModel(view.agent)}</span>
                          </button>`
                        : html`${
                              folder &&
                              html`<span class="title-folder" aria-hidden="true">${folder}</span>`
                          }
                          ${
                              branch &&
                              (branchAvailable()
                                  ? html`<button
                                        class="title-branch"
                                        aria-label=${view.branch?.detached ? `No branch, at ${branch}: switch to one` : `Branch ${branch}: switch or make a branch`}
                                        title=${`${branch}\n${view.branch?.detached ? "No branch: switch to one" : "Switch or make a branch"}`}
                                        onClick=${() => openSheet({ type: "branch" })}
                                    >
                                        <${Icon} name="fork" size=${10} /><span class="title-branch-name">${branch}</span>
                                    </button>`
                                  : html`<span class="title-branch" title=${branch}>
                                        <${Icon} name="fork" size=${10} /><span class="title-branch-name">${branch}</span>
                                    </span>`)
                          }
                          ${
                              conversation?.worktree &&
                              html`<button
                                  class="title-worktree"
                                  title=${
                                      source
                                          ? `Inspect or remove this git worktree of ${shortPath(source, server?.home)}`
                                          : "Inspect or remove this git worktree"
                                  }
                                  onClick=${() => openSheet({ type: "worktree" })}
                              >
                                  worktree${
                                      source &&
                                      html`<span class="worktree-source"> of ${nameOf(source, server?.home)}</span>`
                                  }
                              </button>`
                          }`
                }
            </span>
        </div>
        ${slotItems("topbar").map(({ node }) => node)}
    </header>`;
}

// The level of a notice, for the eye and the ear: an error and a warning each have their own sign, not only a color.
const NOTICE_SIGNS = {
    error: { word: "Error", path: "M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18zM12 8v5M12 16.5v.01" },
    warning: { word: "Warning", path: "M12 4l9 16H3zM12 10v4M12 17v.01" },
};

/**
 * A notice, as a small tile: a state square in its level's color (an error's and a warning's sign instead), the
 * message, and a countdown line until it goes. A tap dismisses it, or does what it offers (a chevron says so); on a
 * phone, a swipe up puts it away. One that waits behind "+N more" is `tucked`: the countdown of an error, or of one
 * that offers something (Undo), holds until it shows.
 */
function Notice({ notice, leaving, tucked }) {
    const ref = useRef(null);
    const [pointed, setPointed] = useState(false);
    const [focused, setFocused] = useState(false);
    const held = (pointed || focused) && !leaving;
    const sign = NOTICE_SIGNS[notice.level];
    // A notice that waited behind "+N more" counts down what it had left when it shows.
    const life = useMemo(() => noticeLeft(notice.id) || notice.life, [tucked]);

    // Its countdown, and the line that shows it, wait while it is being read or reached for.
    useEffect(
        () =>
            holdNotice(
                notice.id,
                held || (tucked && (notice.level === "error" || Boolean(notice.action))),
            ),
        [held, tucked],
    );

    useDragToClose(ref, {
        dir: "up",
        onClose: () => dismiss(notice.id),
        enabled: BOTTOM_SHEETS.matches,
        // It fades as it goes, not the stack behind it.
        scrim: ref,
    });

    return html`<button
        ref=${ref}
        class=${`notice ${notice.level} ${notice.action ? "acts" : ""} ${held ? "held" : ""} ${leaving ? "leaving" : ""}`}
        data-part="notice"
        data-notice=${notice.id}
        hidden=${tucked}
        style=${`--life:${life ?? 4500}ms`}
        onPointerEnter=${() => setPointed(true)}
        onPointerLeave=${() => setPointed(false)}
        onFocus=${() => setFocused(true)}
        onBlur=${() => setFocused(false)}
        onClick=${() => {
            dismiss(notice.id);
            notice.action?.();
        }}
    >
        ${
            sign
                ? html`<${Icon} path=${sign.path} size=${16} class="notice-sign" />`
                : html`<span class="notice-mark" aria-hidden="true"></span>`
        }
        <span class="notice-text">
            ${sign && html`<span class="notice-level">${sign.word}: </span>`}${notice.message}
        </span>
        <${Icon} name=${notice.action ? "chevron" : "close"} size=${14} />
    </button>`;
}

/**
 * Notices: each slides in, counts down, and slides out when it goes. They keep clear of the bars at the top (see
 * `placeNotices`), and as many show as fit there, up to three (two on a phone): the rest wait behind "+N more".
 */
function Notices() {
    const { notices } = store.state;
    const [gone, setGone] = useState([]);
    const [fit, setFit] = useState(NOTICES_SHOWN);
    const [open, setOpen] = useState(false);
    // Room for one notice only: "+N more" goes beside it (see the layout effect).
    const [tight, setTight] = useState(false);
    const [, remeasure] = useState(0);
    const before = useRef(notices);
    const stack = useRef(null);
    const heights = useRef(new Map());

    useEffect(() => {
        const removed = before.current.filter(
            (notice) => !notices.some((each) => each.id === notice.id),
        );

        before.current = notices;

        if (removed.length === 0) {
            return;
        }

        setGone((list) => [...list, ...removed]);
        setTimeout(
            () => setGone((list) => list.filter((notice) => !removed.includes(notice))),
            160,
        );
    }, [notices]);
    const all = [
        ...notices,
        ...gone.filter((notice) => !notices.some((each) => each.id === notice.id)),
    ].sort((a, b) => a.id - b.id);
    const order = noticeOrder(notices, tight);
    const expanded = open && notices.length > 1;
    const shown = new Set(order.slice(0, expanded ? order.length : fit));
    const more = notices.length - shown.size;

    // Where they go and how many fit, after each draw, and again when the window or a sheet or panel moves.
    useLayoutEffect(() => {
        if (!stack.current) {
            return;
        }

        const room = placeNotices(stack.current);

        for (const element of stack.current.querySelectorAll(".notice:not([hidden])")) {
            heights.current.set(Number(element.dataset.notice), element.offsetHeight);
        }

        const overSheet = stack.current.dataset.over === "sheet";
        const next = overSheet
            ? 1
            : noticesThatFit(
                  order,
                  heights.current,
                  room,
                  BOTTOM_SHEETS.matches ? NOTICES_SHOWN_PHONE : NOTICES_SHOWN,
              );

        if (next !== fit) {
            setFit(next);
        }

        // Room for one notice only (by a modal sheet, or a short gap such as above a phone's sheet on its side): "+N
        // more" goes beside it, not below it over what is there.
        const first = heights.current.get(order[0]?.id) ?? 46;
        const narrow = order.length > 1 && (overSheet || (next === 1 && first + MORE_H > room));

        if (narrow !== tight) {
            setTight(narrow);
        }

        if (open && notices.length <= 1) {
            setOpen(false);
        }
    });
    useEffect(() => {
        if (all.length === 0) {
            return undefined;
        }

        let frame = 0;

        const later = () => {
            cancelAnimationFrame(frame);
            frame = requestAnimationFrame(() => remeasure((n) => n + 1));
        };

        addEventListener("resize", later);
        visualViewport?.addEventListener("resize", later);
        document.addEventListener("transitionend", later, true);
        document.addEventListener("animationend", later, true);

        return () => {
            cancelAnimationFrame(frame);
            removeEventListener("resize", later);
            visualViewport?.removeEventListener("resize", later);
            document.removeEventListener("transitionend", later, true);
            document.removeEventListener("animationend", later, true);
        };
    }, [all.length === 0]);

    if (all.length === 0) {
        return null;
    }

    // Only the notices are read out, not "+N more" as it changes.
    return html`<div
        class=${`notices ${expanded ? "expanded" : ""} ${tight ? (expanded ? "tall" : "beside") : ""}`}
        data-part="notices"
        ref=${stack}
    >
        <div class="notices-live" role="status" aria-live="polite">
            ${all.map(
                (notice) =>
                    html`<${Notice}
                        key=${notice.id}
                        notice=${notice}
                        leaving=${!notices.includes(notice)}
                        tucked=${notices.includes(notice) && !shown.has(notice)}
                    />`,
            )}
        </div>
        ${
            (more > 0 || expanded) &&
            html`<button
                class="notices-more"
                data-part="notices-more"
                aria-expanded=${expanded}
                onClick=${() => setOpen(!expanded)}
            >
                ${expanded ? "Show fewer" : `+${more} more`}
            </button>`
        }
    </div>`;
}

/** The launcher, kept on screen a moment after it closes so it can fade out. */
function LauncherHost() {
    const [opening, setOpening] = useState({ n: 0, returnTo: document.activeElement });
    const wasOpen = useRef(Boolean(store.state.launcher));

    // Observe logical openings before batched renders: even a close/reopen in one task gets a fresh launcher.
    // Issue #62, reported by @arunsathiya: a retained, inert launcher must not reopen without its input focused.
    useLayoutEffect(
        () =>
            store.subscribe((state) => {
                const next = Boolean(state.launcher);

                if (next && !wasOpen.current) {
                    const target = document.activeElement;

                    setOpening((previous) => ({
                        n: previous.n + 1,
                        returnTo:
                            target === document.body || target?.closest(".launcher-overlay")
                                ? previous.returnTo
                                : target,
                    }));
                }

                wasOpen.current = next;
            }),
        [],
    );

    const [open, leaving] = usePresence(store.state.launcher ? opening : null, 150);

    useBack(Boolean(store.state.launcher), () => store.set({ launcher: false }));

    return open
        ? html`<${Launcher} key=${open.n} leaving=${leaving} returnTo=${open.returnTo} />`
        : null;
}

/**
 * The People panel, kept on screen a moment after it closes so it can slide out. Not when the Browser panel or the Files
 * tile takes its place.
 */
function PeopleHost({ shown, replaced }) {
    const [kept, leaving] = usePresence(shown || null, 180);

    if (kept === null || (leaving && replaced)) {
        return null;
    }

    return html`<${PeoplePanel} leaving=${leaving} />`;
}

/**
 * The Browser panel or the Files tile. Where it covers the conversation it is a screen pushed over it, kept a moment
 * after it closes so it can slide away; beside the conversation it goes at once.
 */
function PanelHost({ shown, panel }) {
    const [kept, leaving] = usePresence(shown || null, 240);
    const covering = shown && !panelsBeside();

    // Over the conversation, keys go to the panel (a dialog then, with Tab kept in it), unless something in it already
    // took them; when it goes, they go back to what had them before, unless something else took them meanwhile.
    useLayoutEffect(() => {
        if (!covering) {
            return undefined;
        }

        const opener = document.activeElement;
        const box = document.querySelector(
            ".layout > :is(.files-tile, .browser, .ext-panel):not(.leaving)",
        );

        if (box && !box.contains(opener)) {
            box.focus({ preventScroll: true });
        }

        return () => {
            const active = document.activeElement;

            // Not into a text field on touch screens, where its keyboard would pop up.
            if (
                (active === null || active === document.body || box?.contains(active)) &&
                opener?.isConnected &&
                !box?.contains(opener) &&
                !(
                    matchMedia("(pointer: coarse)").matches &&
                    opener.matches("input, textarea, [contenteditable]")
                )
            ) {
                opener.focus({ preventScroll: true });
            }
        };
    }, [covering]);

    if (kept === null || (leaving && panelsBeside())) {
        return null;
    }

    return html`<${panel} leaving=${leaving} />`;
}

/** An address under `/s/` that names no session (`/s/abc`): a session's or the index's are `/s/12` and `/s/index/…`. */
const STRAY = /^\/s\/(?!index\/|\d+(?:\/|$))/;

/** An address that cannot be a session's: said so, with the way home, as a session that is gone is. */
function NotFound() {
    return html`<main class="scroller" data-part="not-found">
        <div class="empty">
            <p>Session not found. No session has this address.</p>
            <button class="button" onClick=${() => navigate(null)}>Home</button>
        </div>
    </main>`;
}

function App() {
    const state = store.state;
    const boardOver = useRef(null);
    const openingAsk = useOpeningAsk();
    const ready = state.view.conversation != null;

    // A board returns focus to its opener. Remounting the same message box is not a new session,
    // even when the conversation arrives after the board closes.
    useLayoutEffect(() => {
        if (state.board || ready || state.conversationId !== boardOver.current) {
            boardOver.current = state.board ? state.conversationId : null;
        }
    }, [state.board, state.conversationId, ready]);

    useEffect(() => {
        document.title = state.view.conversation?.title
            ? `${state.view.conversation.title} · Pi Pocket`
            : "Pi Pocket";
    }, [state.view.conversation?.title]);

    // A checked device view can draw before `/api/me`; with no copy, keep the usual boot screen.
    if (state.me === undefined && state.view.conversation == null) {
        return html`<${Boot}
            caption=${state.notices.some((notice) => notice.level === "error") ? "waiting for the server" : "starting"}
        />
        <${Notices} />`;
    }

    if (state.me === null) {
        return html`<${SignIn} /><${Notices} />`;
    }

    const inConversation = state.conversationId !== null;
    const rail = prefs().sidebar === "rail";
    // The sidebar and the splash show only on wide screens (style.css): narrower, they are not drawn at all. A phone
    // drew the sidebar's session list beside its own, hidden, on each change and each Back.
    const sidebar = WIDE.matches;
    const sidebarNav = sidebar && !rail && isRailNavigation(state.sheet);
    // The subagents board, or an extension's page, takes the conversation's place, and the panels beside it give it
    // their room.
    const board = state.board;
    const page = !board && state.page !== null;
    const placed = board || page || state.family;
    const browsing =
        inConversation && !placed && state.browserOpen && browserAvailable() && !state.missing;
    const filing = !placed && filesShown(state);
    // An extension's panel, in the same place: one panel at a time, so opening one closes the others.
    const paneling = !placed && !browsing && !filing && extPanelShown(state);
    const people = !placed && !browsing && !filing && !paneling && peopleDocked(state);
    const peeking = !placed && peeksWanted(state);
    const tiles = peeking ? peekTiles(state) : [];
    // The column takes the place beside the conversation when Browser and People leave it free; otherwise a strip,
    // which only shows when there are tiles.
    const peekColumn = peeking && PEEK_WIDE.matches && !browsing && !filing && !paneling && !people;

    return html`<div
        class=${`layout ${inConversation || placed ? "" : "home"} ${browsing ? "browsing" : ""} ${filing ? "filing" : ""} ${paneling ? "paneling" : ""}`}
        data-part="app"
    >
        <aside class="sidebar window" data-part="sidebar">
            ${
                sidebar &&
                html`<div class="sidebar-clip">
                        <${RailNav} folded=${rail} />
                        ${
                            !rail &&
                            (sidebarNav
                                ? html`<${SidebarNavigation} />`
                                : html`<${SessionList}
                                      canFind=${!placed && !state.missing && Boolean(state.view.conversation)}
                                  />`)
                        }
                    </div>
                    ${!rail && html`<${ResizeHandle} />`}`
            }
        </aside>
        <div class=${`pane window ${placed ? "boarded" : ""}`} data-part="pane">
            ${
                board === "running"
                    ? html`<${RunningBoard} />`
                    : board
                      ? html`<${SubagentsBoard} />`
                      : page
                        ? html`<${ExtensionPage} key=${`${state.page.module}:${state.page.id}`} />`
                        : state.family
                          ? html`<${SessionList}
                                key=${state.family.key}
                                explorer=${state.family}
                            />`
                          : inConversation
                            ? html`${prefs().sessionTabs && html`<${SessionTabs} />`}
                    <${Topbar} />
                    <${LinkedSessions} />
                    ${
                        peeking &&
                        tiles.length > 0 &&
                        !peekColumn &&
                        html`<${PeekStrip} tiles=${tiles} />`
                    }
                    <${Transcript} key=${state.conversationId} />
                    ${
                        state.view.conversation &&
                        !state.missing &&
                        // PiP's conversation as a board has PiP's own box, the one its panel has.
                        (pipBoard()
                            ? html`<${PipBoardBox}><${StatusLine} /><//>`
                            : html`<${Composer}
                                  key=${state.conversationId}
                                  focusOnOpen=${
                                      !openingAsk &&
                                      (!filing || panelsBeside()) &&
                                      state.conversationId !== chatLaunch &&
                                      state.conversationId !== boardOver.current
                                  }
                              />`)
                    }`
                            : STRAY.test(location.pathname)
                              ? html`<${NotFound} />`
                              : sidebar
                                ? html`<${Splash} />`
                                : html`<div class="home-list" data-part="home-list">
                                    <${PinnedRailShortcuts} compact=${true} />
                                    <${SessionList} />
                                </div>`
            }
        </div>
        ${
            inConversation &&
            html`<${PeekHost}
                shown=${peekColumn}
                tiles=${tiles}
                replaced=${browsing || filing || paneling || people}
            />`
        }
        <${PanelHost}
            key=${`browser:${state.conversationId}`}
            shown=${browsing}
            panel=${BrowserPanel}
        />
        <${PanelHost} key=${`files:${state.conversationId}`} shown=${filing} panel=${FilesPanel} />
        <${PanelHost}
            key=${`ext:${state.conversationId}`}
            shown=${paneling}
            panel=${ExtensionPanel}
        />
        ${
            inConversation &&
            html`<${PeopleHost} shown=${people} replaced=${browsing || filing || paneling} />`
        }
        ${!sidebar && html`<${RailNav} mobile=${true} />`}
        <${Drawer} />
        <${PipHost} />
        <${Sheets}
            sideOccupied=${browsing || filing || paneling || people || peekColumn || state.pipOpen}
            sidebarOpen=${sidebar && !rail}
        />
        <${QuoteReplyButton} />
        <${LauncherHost} />
    </div>
    <${AssistantHost} />
    <${Notices} />`;
}

// ─── Windows and keys ───────────────────────────────────────────────────────────

/** Some touch browsers ignore interactive-widget=resizes-content and shrink only the visual viewport. */
function startKeyboardViewport(root) {
    const viewport = window.visualViewport;

    if (!viewport || window !== window.top || !matchMedia("(any-pointer: coarse)").matches) {
        return;
    }

    let frame = 0;

    function fit() {
        frame = 0;

        const { height, offsetTop, scale } = viewport;
        const typing = document.activeElement?.matches(".pane > .composer-wrap .composer textarea");

        if (typing && scale === 1 && height > 0) {
            // #app stays at 100dvh. A normal resize leaves no gap; ignore small gaps from the browser bars.
            const app = root.getBoundingClientRect();
            const gap = app.height - height;

            if (gap >= 100) {
                // Follow the browser's pan without scrolling the page or following elastic overscroll.
                const top = Math.min(gap, Math.max(0, offsetTop - app.top));

                root.style.setProperty("--keyboard-viewport", `${height}px`);
                root.style.paddingTop = top ? `${top}px` : "";

                return;
            }
        }

        root.style.removeProperty("--keyboard-viewport");
        root.style.paddingTop = "";
    }

    const schedule = () => {
        frame ||= requestAnimationFrame(fit);
    };

    viewport.addEventListener("resize", schedule);
    viewport.addEventListener("scroll", schedule);
    // The border box changes when 100dvh catches up after a resize, not when we change the padding.
    new ResizeObserver(schedule).observe(root, { box: "border-box" });
    addEventListener("scroll", schedule);
    addEventListener("pageshow", schedule);
    root.addEventListener("focusin", schedule);
    root.addEventListener("focusout", schedule);
}

/** Which window has focus, as Hyprland shows it: the one under the mouse (Omarchy's follow_mouse), or that took a tap or a key. */
function focusWindow(event) {
    if (event.type === "pointerover" && event.pointerType !== "mouse") {
        return;
    }

    const win = event.target.closest?.(".window");

    if (!win) {
        return;
    }

    // By the window's part name, as themes know it: `sidebar`, `peeks`, `people-panel`, `browser-panel`, `files-panel`,
    // `extension-panel`.
    const name =
        [
            "sidebar",
            "peeks",
            "people-panel",
            "browser-panel",
            "files-panel",
            "extension-panel",
        ].find((each) => win.matches(`[data-part~="${each}"]`)) ?? "pane";

    if (document.documentElement.dataset.focus !== name) {
        document.documentElement.dataset.focus = name;
    }
}

// The conversation's window has the focus until another takes it: `data-focus` always names one, for themes too.
document.documentElement.dataset.focus ??= "pane";
document.addEventListener("pointerover", focusWindow, true);
document.addEventListener("pointerdown", focusWindow, true);
document.addEventListener("focusin", focusWindow, true);

/** What Option+1…9 types on a Mac's US and ABC layouts. */
const OPTION_DIGITS = ["¡", "™", "£", "¢", "∞", "§", "¶", "•", "ª"];
/**
 * Whether an Option digit here typed another sign than `OPTION_DIGITS`: a layout such as British shares some signs
 * (`¡`) but not others (`#`), so from then on a session opened by number leaves its message box unfocused.
 */
let otherOptionDigits = false;
const typingIn = (target) =>
    target instanceof HTMLElement &&
    (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
const wide = () => WIDE.matches;

/** Go to the session `by` places away in workspace order, wrapping around. */
function step(by) {
    const order = workspaceOrder();

    if (order.length === 0) {
        return;
    }

    const at = order.findIndex((session) => session.id === openId());

    const next = order[(at + by + order.length) % order.length].id;

    openingByAlt(next);
    navigate(next);
}

/** Whether the keys go to App settings' Shortcut field, which records them instead. */
const recordingKeys = (event) => event.target?.closest?.('[data-recording="true"]') != null;

// Assistant mode's shortcut, before any field, button, or list sees the keys (capture): a combination it allows, such
// as Alt+Enter or Ctrl+Alt+J, must not send a message or move a selection. Its own keys never go further.
addEventListener(
    "keydown",
    (event) => {
        if (event.isComposing || recordingKeys(event)) {
            return;
        }

        if (!store.state.me) {
            if (isAssistantShortcut(event)) {
                console.debug("Assistant shortcut ignored: not signed in");
            }

            return;
        }

        if (handleAssistantKeyDown(event)) {
            event.stopPropagation();
        }
    },
    true,
);

addEventListener(
    "keyup",
    (event) => {
        if (!recordingKeys(event) && handleAssistantKeyUp(event)) {
            event.stopPropagation();
        }
    },
    true,
);

addEventListener("keydown", (event) => {
    if (event.isComposing) {
        return;
    }

    if (event.key === "Alt") {
        document.documentElement.dataset.alt = "on";
    }

    // Cmd on Apple keyboards, where Ctrl+K and Ctrl+B edit text; Ctrl elsewhere.
    const mod = APPLE ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const key = event.key.toLowerCase();

    if (event.defaultPrevented || !store.state.me) {
        return;
    }

    // Esc always closes Assistant mode first (cancelling listening or stopping spoken replies).
    if (event.key === "Escape" && isAssistantOpen()) {
        event.preventDefault();
        closeAssistant();

        return;
    }

    // While Assistant mode is open, ignore the app's other global shortcuts (Esc ran above, its shortcut in capture).
    if (isAssistantOpen()) {
        return;
    }

    if (mod && !event.altKey && !event.shiftKey && key === "k") {
        event.preventDefault();
        store.set({ launcher: !store.state.launcher, drawer: false });

        return;
    }

    // Find in this session: the browser's own find misses the messages the transcript does not draw.
    if (
        mod &&
        !event.altKey &&
        !event.shiftKey &&
        key === "f" &&
        store.state.view.conversation &&
        !store.state.launcher &&
        !store.state.board &&
        !store.state.page
    ) {
        event.preventDefault();
        openSheet({ type: "find" });

        return;
    }

    if (mod && !event.altKey && !event.shiftKey && key === "b") {
        event.preventDefault();

        if (wide()) {
            setPrefs({ sidebar: prefs().sidebar === "rail" ? "open" : "rail" });
        } else {
            store.set({ drawer: !store.state.drawer });
        }

        return;
    }

    // Option types characters on Apple keyboards, and AltGr does on many layouts.
    const altShortcut =
        event.altKey && !event.ctrlKey && !event.metaKey && !event.getModifierState?.("AltGraph");
    const altTypes = APPLE && typingIn(event.target);
    const digit = altShortcut && /^Digit([1-9])$/.exec(event.code);
    const inBox =
        event.target === document.activeElement &&
        event.target instanceof HTMLTextAreaElement &&
        event.target.matches(".composer textarea");

    // In the Mac message box, take only an unshifted Option digit that names a session, and only where it types the
    // US or ABC layout's sign (`OPTION_DIGITS`): other layouts type `#`, `@`, `[`, or `{` with it.
    if (
        digit &&
        (!altTypes ||
            (inBox &&
                !event.shiftKey &&
                event.keyCode !== 229 &&
                event.key === OPTION_DIGITS[Number(digit[1]) - 1]))
    ) {
        const session = workspaceOrder()[Number(digit[1]) - 1];

        if (session || !altTypes) {
            event.preventDefault();

            if (session) {
                // Where Option+digit types another sign, the box cannot take the next one: leave it unfocused.
                if (event.key !== OPTION_DIGITS[Number(digit[1]) - 1] && !event.shiftKey) {
                    otherOptionDigits = true;
                }

                if (otherOptionDigits) {
                    openingByAlt(session.id);
                }

                launchSession(session.id);
            }

            return;
        }
    }

    if (altShortcut && !altTypes) {
        if (event.code === "ArrowDown" || event.code === "ArrowUp") {
            event.preventDefault();
            step(event.code === "ArrowDown" ? 1 : -1);

            return;
        }

        if (event.code === "KeyN" && canSteer() && !scoped()) {
            event.preventDefault();
            openSheet({ type: "cwd", mode: "new" });

            return;
        }

        if (event.code === "KeyP" && store.state.server?.peeks === true) {
            event.preventDefault();
            togglePeeks();

            return;
        }

        if (event.code === "KeyT") {
            event.preventDefault();
            notify("info", `Show thinking: ${thinkingName(toggleThinking())}.`);

            return;
        }

        // The panels are not beside the subagents board, nor an extension's page.
        if (
            event.code === "KeyB" &&
            store.state.conversationId !== null &&
            !store.state.board &&
            !store.state.page &&
            browserAvailable()
        ) {
            event.preventDefault();
            toggleBrowser();

            return;
        }

        if (event.code === "KeyE" && !store.state.board && !store.state.page && filesAvailable()) {
            event.preventDefault();
            toggleFilesByKey();

            return;
        }

        // PiP, the assistant over every screen; not under a sheet, where it would open unseen.
        if (event.code === "KeyA" && pipAvailable() && !store.state.sheet) {
            event.preventDefault();
            togglePip();

            return;
        }

        // Dictation into the message box in view: PiP's while it is open, else the session's.
        if (
            event.code === "KeyV" &&
            !store.state.sheet &&
            !store.state.launcher &&
            toggleDictation()
        ) {
            event.preventDefault();

            return;
        }
    }

    // Esc closes PiP first, unless a sheet or the launcher is over it: those close first.
    if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        (store.state.pipOpen || pipBoard()) &&
        !store.state.sheet &&
        !store.state.launcher
    ) {
        event.preventDefault();
        closePip();

        return;
    }

    // Esc closes the Files tile, Browser panel, or Extension panel where it covers the conversation, as back does.
    // What is inside takes it first: a file open over the tree, the page in the panel, a field.
    const cover =
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !store.state.sheet &&
        !store.state.launcher &&
        !store.state.drawer &&
        document.querySelector(
            '.layout > [aria-modal="true"]:is(.files-tile, .browser, .ext-panel):not(.leaving)',
        );

    if (cover) {
        event.preventDefault();

        if (cover.classList.contains("files-tile")) {
            setFilesOpen(false);
        } else if (cover.classList.contains("browser")) {
            setBrowserOpen(false);
        } else {
            closeExtPanel();
        }

        return;
    }

    if (event.key === "Escape" && !event.defaultPrevented) {
        stopOnSecondEscape();
    }

    if (
        event.key === "?" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !typingIn(event.target) &&
        !store.state.sheet &&
        !store.state.launcher
    ) {
        event.preventDefault();
        openSheet({ type: "shortcuts" });
    }
});
/** When Esc was last pressed while Pi worked: a second press soon after stops it. */
let escapedAt = 0;
/** The notice the first press shows. */
let escapeNotice = null;
const ESCAPE_TWICE_MS = 1500;

/** Esc twice stops Pi, as Esc does in other agents' terminals. Twice, since Esc also closes things and leaves fields. */
function stopOnSecondEscape() {
    const { view, sheet, launcher, board, page, drawer } = store.state;

    // Esc closes these first.
    if (sheet || launcher || board || page || drawer || !view.live?.busy || !canSteer()) {
        return;
    }

    if (Date.now() - escapedAt < ESCAPE_TWICE_MS) {
        escapedAt = 0;
        // Pressed again: what it asked for is done.
        dismiss(escapeNotice);
        attempt(actions.abort);

        return;
    }

    escapedAt = Date.now();
    const notice = (escapeNotice = notify("info", "Press Esc again to stop Pi."));

    // Up only while a second press stops Pi.
    setTimeout(() => dismiss(notice), ESCAPE_TWICE_MS);
}

const altUp = () => delete document.documentElement.dataset.alt;

addEventListener("keyup", (event) => {
    if (event.key === "Alt") {
        altUp();
    }
});
addEventListener("blur", () => {
    altUp();
    handleAssistantBlur();
});

// The whole tree re-renders from the store; Preact's diff keeps that cheap. Batched per microtask.
startTheme();
// Where the session list is not beside the conversation, a conversation opened straight away gets it under it, so back
// goes to the list rather than out of the app.
startHistory({ home: !wide() });
startEdgeBack();
// One hand on a phone: on the conversation, swipe right to go back and left for the Files tile; swipe up from the
// message box for the places.
startSwipes((where) => {
    const { conversationId, view, missing } = store.state;

    // The subagents board or an extension's page in the conversation's place (or the home screen's): right goes back,
    // as its × does.
    if (where === "board") {
        return { right: { path: iconPath("back"), label: "Back", run: goBack } };
    }

    if (conversationId === null || !view.conversation || missing) {
        return {};
    }

    // Back through history, where Files has its entry. Opened by the page's first gesture, a swipe and not a tap, it has
    // none yet (`back.js` waits for a tap): history's back would leave the session, so the swipe closes Files itself.
    if (where === "files") {
        return {
            right: {
                path: iconPath("back"),
                label: "Back",
                run: () =>
                    (history.state?.pocket?.layers ?? 0) > 0 ? goBack() : setFilesOpen(false),
            },
        };
    }

    // Back to the list, or to the session before when that is where back goes.
    const toList = !canGoBack() || history.state?.pocket?.back === 1;

    return {
        right: {
            path: iconPath("back"),
            label: toList ? "Sessions" : "Back",
            run: () => (canGoBack() ? goBack() : toSessions()),
        },
        left: filesAvailable()
            ? { path: iconPath("folder"), label: "Files", run: () => setFilesOpen(true) }
            : null,
        up: () => openSheet({ type: "places" }),
    };
});
const root = document.getElementById("app");
let queued = false;
let chatLaunch = null;

startKeyboardViewport(root);

store.subscribe(() => {
    if (queued) {
        return;
    }

    queued = true;
    queueMicrotask(() => {
        queued = false;
        render(html`<${App} />`, root);
    });
});
render(html`<${App} />`, root);
// Back or forward between two addresses with no session (home and a stray one) changes nothing in the store.
addEventListener("popstate", () => queueMicrotask(() => render(html`<${App} />`, root)));

// Wait for the server's view, after the initial panel layout. A cached conversation can appear first:
// do not put the caret in Pi's box, or take it back from someone who already chose another destination.
if (
    new URLSearchParams(location.search).get("chat") === "1" &&
    store.state.conversationId !== null
) {
    replaceAddress(location.pathname);
    chatLaunch = store.state.conversationId;

    const cancel = () => {
        // The first server view can also mount both boxes in the render already queued above.
        queueMicrotask(() => (chatLaunch = null));
        stop();
        removeEventListener("focusin", moved);
        removeEventListener("click", moved, true);
        removeEventListener("keydown", moved);
    };

    const moved = (event) => {
        if (
            event.defaultPrevented ||
            event.target.closest?.("button, a, input, textarea, select, [contenteditable]")
        ) {
            cancel();
        }
    };

    const stop = store.subscribe((state) => {
        if (
            state.conversationId !== chatLaunch ||
            state.me === null ||
            state.missing ||
            state.sheet ||
            state.launcher ||
            state.board ||
            state.page ||
            state.drawer
        ) {
            cancel();
        } else if (viewSynced(chatLaunch)) {
            cancel();

            if (state.me && state.server?.chat && !pipBoard()) {
                openSheet({ type: "chat" });
            }
        }
    });

    addEventListener("focusin", moved);
    addEventListener("click", moved, true);
    addEventListener("keydown", moved);
}

// PiP's notifications open its panel, over whatever was open: `/?pip=1`. Opened once the server says PiP is here.
if (new URLSearchParams(location.search).has("pip")) {
    replaceAddress(location.pathname);
    const stop = store.subscribe(() => {
        if (store.state.server) {
            stop();
            openPip();
        }
    });
}

// Home-screen shortcut: `/?assistant=1` opens Assistant mode ready (never listening without a gesture), then cleans
// the parameter from the URL with `history.replaceState`.
{
    const params = new URLSearchParams(location.search);

    if (params.has("assistant")) {
        params.delete("assistant");
        const nextSearch = params.toString();

        replaceAddress(location.pathname + (nextSearch ? `?${nextSearch}` : "") + location.hash);

        const openWhenReady = () => {
            if (store.state.me && store.state.server) {
                stop();

                if (assistantEnabled()) {
                    openAssistant();
                } else if (pipAvailable()) {
                    notify("info", "Assistant mode is turned off in App settings.");
                } else {
                    notify("info", "Assistant mode needs PiP.");
                }
            }
        };

        const stop = store.subscribe(openWhenReady);

        openWhenReady();
    }
}

// The worker shows notifications and receives what other apps share; it needs a secure page (https or localhost).
registerWorker();
store.subscribe(updateBadge);
store.subscribe(syncPushSubscription);
start();
// Something shared from another app: the service worker kept it, and redirected here to choose where it goes.
const shared = new URLSearchParams(location.search).get("share");

if (shared !== null) {
    replaceAddress(location.pathname);
    takeShare(shared).then(
        (share) =>
            share
                ? store.set({ sheet: { type: "share", share } })
                : notify("error", "What was shared did not arrive. Share it again."),
        () => notify("error", "What was shared could not be read. Share it again."),
    );
}
