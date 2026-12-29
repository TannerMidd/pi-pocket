// Pi Pocket web app. No build step: edit a file under web/ and every open browser reloads.
import { render } from "preact";
import {
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "preact/hooks";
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
import { assistantShortcut } from "./assistant-shortcut.js";
import { folderColor } from "./avatar.js";
import { canGoBack, goBack, replaceAddress, startHistory, useBack } from "./back.js";
import { BrowserButton, BrowserPanel } from "./browser-panel.js";
import { nextWidget, WidgetLayer, WidgetSlot } from "./widget-layer.js";
import { launchWidget } from "./widget-target.js";
import "./widget-work.js";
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
import {
    closeExtPanel,
    ExtensionPage,
    ExtensionPanel,
    extensionLauncherItems,
    extPanelShown,
} from "./extension-ui.js";
import { startEdgeBack, startSwipes, useDragToClose } from "./gestures.js";
import { listBesideHome, startSession } from "./home-service.js";
import { bindActions, keyHint, runKey } from "./keys.js";
import { Launcher, launchSession } from "./launcher.js";
import { walkthroughShown } from "./onboarding.js";
import { Walkthrough } from "./onboarding-screen.js";
import { OldWorktreesBar } from "./old-worktrees.js";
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
import {
    Drawer,
    EssentialNav,
    openRowMenu,
    RailNav,
    ResizeHandle,
    SessionList,
    sessionMark,
    toggleSessions,
    viewSessions,
} from "./sessions.js";
import { SessionTabs } from "./session-tabs.js";
// Loaded for what it does: it gives replies' Markdown the component for pages, images, and diffs in code blocks.
import "./rich.js";
import { takeShare } from "./share.js";
import { QuoteReplyButton } from "./quote-reply.js";
import { PinStrip } from "./rail-pins.js";
import { isRailNavigation, sheetScrimState, Sheets, SidebarNavigation } from "./sheets.js";
import { artifactsAvailable, subagentsAvailable, widgetsAvailable } from "./features.js";
import { defineItem, slotItems } from "./slots.js";
import { headLabel } from "./sheets/branch.js";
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
    toSessions,
    viewSynced,
    workspaceOrder,
    worktreeReleasedOf,
} from "./store.js";
import {
    listFolded,
    motionLevel,
    prefs,
    setPrefs,
    startTheme,
    thinkingName,
    toggleList,
    toggleThinking,
} from "./theme.js";
import { PARTS } from "./shipped-points.js";
import { hasView, renderView, viewKey } from "./views.js";
import { TOUCH, TOUCH_WIDE, WIDE } from "./wide.js";
import { Drawn, drawn, onDrawn } from "./workspace-parts.js";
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
} from "./ui.js";
import { useBarFit } from "./top-bar-fit.js";
import { toggleDictation, voiceAvailable } from "./voice.js";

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
        title=${`Uncommitted changes in this session's folder: ${counted}`}
        aria-label=${`Changes: ${counted}${lines ? `, ${added} lines added and ${removed} removed` : ""}`}
        onClick=${() => setFilesOpen(true, "changes")}
    >
        ${added > 0 && html`<span class="added">+${added}</span>`}
        ${removed > 0 && html`<span class="removed">−${removed}</span>`}
        ${!lines && html`<span>${counted}</span>`}
    </button>`;
}

// The top bar's buttons after the title: the app's own items of the `topbar` slot (slots.js), which a person can hide
// and reorder in Appearance, with extensions' between them. The menu stays last. It is quiet: find, files and changes,
// people while others are here, and the menu. The rest is in the menu (`IN_MENU`), and shows here for who turns it on.
const IN_MENU = { optional: true, note: "In the menu" };

defineItem("topbar", {
    id: "core:subagents",
    ...IN_MENU,
    label: "Subagents working",
    // The list leaves out PiP and quiet archived sessions, and the open session can be one.
    available: () => subagentsAvailable() || (store.state.view.subagents?.length ?? 0) > 0,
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
    id: "core:find",
    label: "Find",
    order: 150,
    render: () =>
        html`<button
            class="icon-button top-toggle find-toggle"
            aria-label="Find in this session"
            aria-expanded=${store.state.sheet?.type === "find"}
            title=${`Find in this session${keyHint("core:find")}`}
            disabled=${!store.state.view.conversation}
            onClick=${() => openSheet({ type: "find" })}
        >
            <${Icon} name="search" size=${17} />
        </button>`,
});
defineItem("topbar", {
    id: "core:changes",
    label: "Changes",
    order: 200,
    render: () => filesAvailable() && html`<${ChangesButton} key=${store.state.conversationId} />`,
});
defineItem("topbar", {
    id: "core:peeks",
    ...IN_MENU,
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
    ...IN_MENU,
    label: "Browser",
    available: browserAvailable,
    order: 500,
    render: () => html`<${BrowserButton} />`,
});
defineItem("topbar", {
    id: "core:artifacts",
    ...IN_MENU,
    label: "Artifacts",
    available: artifactsAvailable,
    order: 600,
    render() {
        const artifacts = store.state.view.artifacts?.length ?? 0;

        return html`<button
            class=${`icon-button badge-host ${artifacts > 0 ? "top-toggle" : "quiet"}`}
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
            <${Icon} name="more" size=${18} />
        </button>`,
});

// PiP opened as a board (Appearance → PiP → Board): its × closes it, back to what was in the session's place.
defineItem("topbar", {
    id: "core:pip-close",
    label: "Close PiP",
    available: pipAvailable,
    order: 1100,
    fixed: true,
    render: () =>
        pipBoard() &&
        html`<button
            class="icon-button pip-close"
            aria-label="Close PiP"
            title="Close PiP"
            onClick=${closePip}
        >
            <${Icon} name="close" />
        </button>`,
});

/** After a subagent's name: the session it works for, which a tap opens, and its model. */
function SubagentPlace({ conversation, agent }) {
    const { parent } = conversation;
    const of = `subagent of ${parent?.title ?? "?"}`;

    return html`${
        parent?.id
            ? html`<button
                      class="title-parent"
                      title=${`Back to ${parent.title ?? "parent session"}`}
                      onClick=${() => navigateUp(parent.id)}
                  >
                      ${of}
                  </button>`
            : html`<span class="title-parent">${of}</span>`
    }
        <button
            class="title-model"
            aria-label=${`Model: ${modelLabel(agent)}: change it`}
            title=${`Model: ${modelLabel(agent)}`}
            onClick=${() => openSheet({ type: "model" })}
        >
            ${shortModel(agent)}
        </button>`;
}

/** The top bar's items that stay the app's own when a person's view draws the bar. */
const BAR_KEPT = new Set(["core:menu", "core:pip-close"]);

function Topbar({ jumpSlot, essential = false }) {
    const [jump, setJump] = useState(null);

    useImperativeHandle(jumpSlot, () => setJump, []);

    const { view, server, me, sessions, conversationId, fromIndex } = store.state;
    const conversation = view.conversation;
    const cwd = view.agent?.cwd ?? conversation?.cwd;
    const sandboxMatch = String(cwd ?? "").match(/^gondolin:\/\/([^/]+)(?:\/(.*))?$/);
    const folder = sandboxMatch ? `sandbox · ${sandboxMatch[1]}` : cwd && nameOf(cwd, server?.home);
    const releasedWorktree = worktreeReleasedOf(conversationId);
    const activeWorktree = releasedWorktree ? null : conversation?.worktree;
    const source = me?.role === "owner" && activeWorktree?.source;
    const branch = headLabel(view.branch) || activeWorktree?.branch;
    // The top bar draws with each update of the conversation, as an answer streams: the session list is looked
    // through again only when it changes.
    const { listed, waiting, forYou } = useMemo(() => {
        const others = sessions.filter(
            (session) => session.waiting && !session.archived && session.id !== conversationId,
        );

        return {
            listed: sessions.find((session) => session.id === conversationId),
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
    const title =
        conversation?.title ?? listed?.title ?? (store.state.missing ? "Not found" : "Loading…");
    const label = listed?.strictDelegation ? `Strict lead · ${title}` : title;
    const place = folder ? `, in ${folder}${branch ? ` on ${branch}` : ""}` : "";
    const path = [cwd && shortPath(cwd, server?.home), branch && `Branch ${branch}`];
    // Only a state with something to say: what is open is read.
    const mark = listed && sessionMark(listed);
    const state = mark && !["seen", "fresh"].includes(mark.shape) ? mark : null;
    // How far down it reaches: PiP's window on a short wide screen stops below its buttons.
    const edge = useEdge("--topbar-h", (rect) => rect.bottom);

    // The back button is always there, whatever draws the rest.
    const backRef = useRef(null);

    useBarFit(backRef);

    const items = slotItems("topbar");
    // A person's view of the bar holds every item but the app's own two, which follow it. Without one, each item keeps
    // its place, also after the menu (`after: "core:menu"`).
    const viewed = hasView("topbar");
    const kept = ({ id }) => BAR_KEPT.has(id);
    const firstKept = items.findIndex(kept);
    const inside = items.filter((item, index) =>
        viewed ? !kept(item) : firstKept === -1 || index < firstKept,
    );
    const following = items.filter((item) => !inside.includes(item));
    const titleBox = () => html`
        <div class="title">
            <button
                class="title-open"
                aria-label=${`${label}${place}: session menu`}
                title=${[...(cwd ? [label, ...path] : []), "Session menu"].filter(Boolean).join("\n")}
                disabled=${!conversation || store.state.me == null}
                onClick=${() => toggleNavigation({ type: "menu" })}
            ></button>
            ${
                state &&
                html`<span
                    class=${`state-mark ${state.shape}`}
                    style=${`--folder:${folderColor(cwd)}`}
                    role="img"
                    aria-label=${state.label}
                ></span>`
            }
            <span class="title-main" data-part="topbar-title" aria-hidden="true">${label}</span>
            <span class="title-sub" data-part="topbar-sub">
                ${
                    conversation?.kind === "subagent"
                        ? html`<${SubagentPlace} conversation=${conversation} agent=${view.agent} />`
                        : activeWorktree
                          ? html`<button
                                class="title-worktree"
                                aria-label=${`Worktree${branch ? ` on ${branch}` : ""}: inspect or remove it`}
                                title=${`Git worktree${source ? ` of ${shortPath(source, server?.home)}` : ""}${branch ? `\nBranch ${branch}` : ""}\nInspect or remove it`}
                                onClick=${() => openSheet({ type: "worktree" })}
                            >
                                <${Icon} name="fork" size=${11} />${branch || "worktree"}
                            </button>`
                          : folder &&
                            html`<span class="title-folder" aria-hidden="true">${folder}</span>`
                }
            </span>
        </div>
    `;
    const own = () => inside.map(({ node }) => node);
    const linked = TOUCH.matches && html`<${LinkedSessions} />`;
    const parent = conversation?.kind === "subagent" ? conversation.parent?.id : undefined;

    return html`<header class="topbar" data-part="topbar" ref=${edge}>
        <button
            ref=${backRef}
            class=${`icon-button badge-host topbar-back ${fromIndex ? "index-back" : ""}`}
            aria-label=${fromIndex ? "Back to results" : back}
            title=${fromIndex ? "Back to results" : "Sessions"}
            onClick=${fromIndex ? goBack : toSessions}
        >
            <${Icon} name="back" size=${22} />
            ${!fromIndex && waiting > 0 && html`<span class="badge warn">${waiting}</span>`}
        </button>
        ${renderView(
            "topbar",
            () => html`${titleBox()}${linked}${jump}${own()}`,
            () => ({
                model: {
                    conversationId,
                    title,
                    folder: folder || null,
                    branch: branch || null,
                    state:
                        viewSessions().find((each) => each.id === conversationId)?.state ?? "idle",
                    subagentOf: parent ?? null,
                    wide: WIDE.matches,
                },
                actions: {
                    menu: () => conversation && me && toggleNavigation({ type: "menu" }),
                    find: () => conversation && openSheet({ type: "find" }),
                    model: () => conversation && openSheet({ type: "model" }),
                    parent: () => parent && navigateUp(parent),
                },
                parts: { Title: titleBox, Items: own },
            }),
            (node) => html`
                <div class="topbar-view" data-part="topbar-view">${node}</div>
                ${linked}${jump}
            `,
        )}
        ${essential && html`<${EssentialNav} />`}
        ${following.map(({ node }) => node)}
    </header>`;
}

const NOTICE_SIGNS = {
    error: { word: "Error", path: "M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18zM12 8v5M12 16.5v.01" },
    warning: { word: "Warning", path: "M12 4l9 16H3zM12 10v4M12 17v.01" },
};

function Notice({
    notice,
    leaving,
    replacing = false,
    promoted = false,
    below = false,
    queued,
    visible,
    more,
    hold,
}) {
    const ref = useRef(null);
    const [pointed, setPointed] = useState(false);
    const [focused, setFocused] = useState(false);
    const held = pointed || focused;
    const sign = NOTICE_SIGNS[notice.level];

    useLayoutEffect(() => {
        if (!visible || queued || leaving) {
            return;
        }

        if (held) {
            hold(notice);

            return () => hold(null);
        }

        const button = ref.current;
        const progress = (left) =>
            button.style.setProperty("--remaining", (left ?? 0) / notice.life);

        progress(holdNotice(notice.id, false));

        return () => progress(holdNotice(notice.id, true));
    }, [visible, queued, held, leaving]);

    useDragToClose(ref, {
        dir: below ? "down" : "up",
        onClose: () => dismiss(notice.id),
        enabled: true,
        // It fades as it goes, not the stack behind it.
        scrim: ref,
    });

    return html`<button
        ref=${ref}
        class=${`notice ${notice.level} ${notice.action ? "acts" : ""} ${held ? "held" : ""} ${leaving ? "leaving" : ""} ${replacing ? "replacing" : ""}`}
        data-part="notice"
        data-promoted=${promoted ? "true" : undefined}
        hidden=${queued}
        disabled=${leaving}
        inert=${leaving || undefined}
        aria-hidden=${leaving ? "true" : undefined}
        style=${`--life:${notice.life}ms`}
        onPointerEnter=${() => setPointed(true)}
        onPointerLeave=${() => setPointed(false)}
        onMouseDown=${(event) => event.preventDefault()}
        onFocus=${() => setFocused(true)}
        onBlur=${() => setFocused(false)}
        onClick=${() => {
            if (leaving) {
                return;
            }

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
        ${more > 0 && html`<span class="notice-more">+${more}</span>`}
        ${
            notice.label
                ? html`<span class="notice-action">${notice.label}</span>`
                : html`<${Icon} name=${notice.action ? "chevron" : "close"} size=${14} />`
        }
    </button>`;
}

/** One row in the pane. Over a sheet, use only the space outside it, or wait for it to close. */
function Notices() {
    const { notices, sheet, auth } = store.state;
    const ref = useRef(null);
    const [held, hold] = useState(null);
    const [shown, show] = useState(null);
    const [below, setBelow] = useState(false);
    // An Undo comes first, but never replace a button under a pointer or keyboard focus.
    const next = notices.includes(held)
        ? held
        : (notices.find((notice) => notice.label) ?? notices[0]);
    const [front, leaving] = usePresence(next ?? null, 160);
    const visible = shown === front;
    const prevFront = useRef(front);
    const swap = useRef(null);
    const swapTimer = useRef(0);
    const [, setSwapTick] = useState(0);
    const reduced = motionLevel() === "reduced";

    // A swipe must keep moving the same notice node while the next notice takes its place.
    const prev = prevFront.current;

    if (reduced) {
        swap.current = null;
    } else if (
        prev &&
        front &&
        !leaving &&
        prev.id !== front.id &&
        !notices.some((each) => each.id === prev.id)
    ) {
        swap.current = { leaving: prev, promotedId: front.id };
    } else if (
        swap.current &&
        (!front || leaving || notices.some((each) => each.id === swap.current.leaving.id))
    ) {
        swap.current = null;
    }

    prevFront.current = leaving ? null : front;
    const activeSwap = swap.current;
    const swapId = activeSwap?.leaving.id ?? null;

    useEffect(() => {
        clearTimeout(swapTimer.current);
        swapTimer.current = 0;

        if (swapId === null) {
            return;
        }

        swapTimer.current = setTimeout(() => {
            swapTimer.current = 0;
            swap.current = null;
            setSwapTick((n) => n + 1);
        }, 160);
    }, [swapId]);
    useEffect(() => () => clearTimeout(swapTimer.current), []);

    useLayoutEffect(() => {
        const row = ref.current;

        if (!row) {
            return;
        }

        const viewport = window.visualViewport;
        const selector = '.sheet[aria-modal="true"]:not([inert] *)';
        // Leave a short pane to its controls. The dock itself measures this row.
        const minimum = row.previousElementSibling?.matches(".topbar") ? 420 : 300;

        const fit = () => {
            const height = viewport?.height ?? innerHeight;
            const top = viewport?.offsetTop ?? 0;
            const modal = [...document.querySelectorAll(selector)].at(-1);

            row.hidden = !modal && height < minimum && row.parentElement.matches(".pane");
            row.toggleAttribute("data-modal", Boolean(modal));

            // offsetTop is where the sheet will rest, even while it is sliding in.
            const above = (modal?.offsetTop ?? 0) + top;
            const isBelow = Boolean(modal && above < row.offsetHeight + 8);

            row.toggleAttribute("data-below", isBelow);
            setBelow(isBelow);

            const box = row.getBoundingClientRect();
            const clear = !modal || box.bottom <= above || box.top >= above + modal.offsetHeight;
            const inView = box.height > 0 && box.top >= top && box.bottom <= top + height;

            show(!document.hidden && clear && inView ? front : null);
        };

        const observer = new ResizeObserver(fit);

        observer.observe(row);
        observer.observe(row.parentElement);

        for (const layer of document.querySelectorAll(".sheet")) {
            observer.observe(layer);
        }

        viewport?.addEventListener("resize", fit);
        viewport?.addEventListener("scroll", fit);
        document.addEventListener("visibilitychange", fit);
        fit();

        return () => {
            observer.disconnect();
            viewport?.removeEventListener("resize", fit);
            viewport?.removeEventListener("scroll", fit);
            document.removeEventListener("visibilitychange", fit);
        };
    }, [front, sheet, auth]);

    if (!front) {
        return null;
    }

    const stacked = !leaving && notices.length > 1;
    const items = [
        ...(activeSwap ? [{ notice: activeSwap.leaving, replacing: true }] : []),
        ...(leaving ? [front] : notices).map((notice) => ({ notice, replacing: false })),
    ];

    return html`<div
        ref=${ref}
        class="notices"
        data-waiting=${!visible || undefined}
        data-stacked=${stacked || undefined}
        data-part="notices"
        role="status"
        aria-live="polite"
    >
        ${items.map(
            ({ notice, replacing }) =>
                html`<${Notice}
                    key=${notice.id}
                    notice=${notice}
                    hold=${hold}
                    more=${replacing ? notices.length : notices.length - 1}
                    below=${below}
                    promoted=${!replacing && activeSwap?.promotedId === notice.id}
                    queued=${!replacing && notice !== front}
                    visible=${visible}
                    leaving=${replacing || leaving}
                    replacing=${replacing}
                />`,
        )}
        ${stacked && html`<span class="notice-stack" aria-hidden="true"></span>`}
    </div>`;
}

function LauncherHost({ sideOccupied, sidebarOpen }) {
    const [opening, setOpening] = useState({ n: 0, returnTo: document.activeElement });
    const wasOpen = useRef(Boolean(store.state.launcher));
    const lastOver = useRef(null);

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
                        returnTo: target?.closest(".launcher-overlay")
                            ? previous.returnTo
                            : target && target !== document.body
                              ? target
                              : null,
                    }));
                }

                wasOpen.current = next;
            }),
        [],
    );

    const isOpen = Boolean(store.state.launcher);
    const surface = sheetScrimState(store.state.sheet, { sideOccupied, sidebarOpen });
    const liveOver = surface === "modal" ? "sheet" : surface === "pop" ? "pop" : null;

    if (isOpen) {
        lastOver.current = liveOver;
    }

    // Drop the launcher immediately on a scrim handoff so both cards never appear together.
    const handoffToSheet = !isOpen && surface === "modal" && lastOver.current !== "sheet";
    const [open, leaving] = usePresence(isOpen ? opening : null, handoffToSheet ? 0 : 150);
    const over = isOpen ? liveOver : lastOver.current;

    useBack(isOpen, () => store.set({ launcher: false }));

    return open
        ? html`<${Launcher}
              key=${open.n}
              leaving=${leaving}
              returnTo=${open.returnTo}
              over=${over}
          />`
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

const PANELS = {
    files: FilesPanel,
    browser: BrowserPanel,
    extension: ExtensionPanel,
};
const activePanel = ".layout :is(.files-tile, .browser, .ext-panel):not(.leaving)";

function PanelHost({ shown }) {
    const [kept, leaving] = usePresence(shown, 240);
    const docked = panelsBeside() ? shown : null;
    const covering = docked ? null : shown;

    // The dock can be dragged, clamped by the conversation, or moved by a theme. Remember its actual
    // edges, not its preferred width. An exit floats there, so the transcript reflows only once.
    useLayoutEffect(() => {
        const box = docked && document.querySelector(activePanel);

        if (!box) {
            return;
        }

        let inset;
        const observer = new ResizeObserver(() => {
            const { offsetLeft: x, offsetTop: y, offsetWidth: w, offsetHeight: h } = box;

            inset = `${y}px ${innerWidth - x - w}px ${innerHeight - y - h}px ${x}px`;
        });

        observer.observe(box);
        observer.observe(box.parentElement);

        return () => {
            observer.disconnect();

            if (inset && box.classList.contains("leaving")) {
                box.style.setProperty("--dock-inset", inset);
            }
        };
    }, [docked]);

    // Docking is not dismissal. Keep the keys in a focused panel control until the panel closes.
    const returnTo = useRef(null);

    const restore = () => {
        if (!returnTo.current) {
            return;
        }

        const { box, opener } = returnTo.current;
        const active = document.activeElement;

        returnTo.current = null;

        if (
            (!active || active === document.body || box.contains(active)) &&
            opener?.isConnected &&
            !(
                matchMedia("(pointer: coarse)").matches &&
                opener.matches("input, textarea, [contenteditable]")
            )
        ) {
            opener.focus({ preventScroll: true });
        }
    };

    useLayoutEffect(() => restore, [shown]);
    useLayoutEffect(() => {
        const opener = document.activeElement;
        const box = covering && document.querySelector(activePanel);

        if (box && !box.contains(opener)) {
            returnTo.current = { box, opener };
            box.focus({ preventScroll: true });
        } else if (!covering && returnTo.current?.box === opener) {
            // Only the dialog itself took focus, not a control in it.
            restore();
        }
    }, [covering]);

    if (kept === null) {
        return null;
    }

    return html`<${PANELS[kept]} leaving=${leaving} />`;
}

// `/s/abc`: neither a session (`/s/12`) nor the index (`/s/index/…`).
const STRAY = /^\/s\/(?!index\/|\d+(?:\/|$))/;

function NotFound() {
    return html`<main class="scroller" data-part="not-found">
        <div class="empty">
            <p>Session not found. No session has this address.</p>
            <button class="button" onClick=${() => navigate(null)}>Home</button>
        </div>
    </main>`;
}

// Keep one list behind the folding edge. A reversal reveals the same rows and search field.
function SidebarList({ folded, canFind }) {
    const [shown, leaving] = usePresence(folded ? null : true, 240);

    return shown && html`<${SessionList} location="sidebar" inert=${leaving} canFind=${canFind} />`;
}

/** New, as the list's own button and its key do it. */
const newSession = () => startSession(".new-button");

const SEARCH = ".home-list .search input";

/**
 * The list of Home can change hands while a person types in its search: the module that draws Home came, or went. The
 * list keeps the words itself (`listKept`), and this the caret. `drawn`: who draws it now.
 */
function useKeptCaret(drawn) {
    const was = useRef({ drawn, caret: null }).current;

    if (was.drawn !== drawn) {
        const field = document.activeElement;

        was.drawn = drawn;
        was.caret = field?.matches(SEARCH) ? [field.selectionStart, field.selectionEnd] : null;
    }

    useLayoutEffect(() => {
        const field = was.caret && document.querySelector(SEARCH);

        if (field && field !== document.activeElement) {
            field.focus();
            field.setSelectionRange(...was.caret);
        }

        was.caret = null;
    }, [drawn]);
}

/**
 * What Pi Pocket itself has for Home: with no module to draw it (it is on its way, off, or failed, or in safe mode). The
 * list, or beside it a way to begin.
 */
function PlainHome({ list }) {
    if (!listBesideHome()) {
        return html`<div class="home-list" data-part="home-list">
            ${!WIDE.matches && html`<${PinStrip} />`}
            ${list()}
        </div>`;
    }

    return html`<div class="scroller">
        <div class="empty">
            ${
                canSteer() && !scoped()
                    ? html`<button class="button primary" onClick=${newSession}>New session</button>`
                    : html`<p>Choose a session from the list.</p>`
            }
            <button class="button" onClick=${() => store.set({ launcher: true })}>Launcher</button>
        </div>
    </div>`;
}

/**
 * What `/` shows. A module draws it (`DEFAULTS` in `shipped-points.js`), or this person's own: a welcome beside the
 * session list, or the list where that does not stand beside it.
 */
function Home({ sidebar, listOut }) {
    const list = () => html`<${Drawn} name="sessions" /><${SessionList} location="home" />`;
    const plain = () => html`<${PlainHome} list=${list} />`;
    // The sidebar's own, where it has it: never two lists.
    const holdsList = !listBesideHome() || listOut;

    useKeptCaret(viewKey("home"));

    return renderView(
        "home",
        plain,
        () => {
            const model = {
                sessions: viewSessions(),
                loaded: store.state.sessionsLoaded,
                wide: sidebar,
                user: store.state.me?.name ?? null,
            };
            const actions = {
                open: (id) =>
                    store.state.sessions.some((session) => session.id === id) && navigate(id),
                openMenu: (id) => openRowMenu(id),
                launcher: () => store.set({ launcher: true }),
                ...(canSteer() && !scoped() ? { newSession } : {}),
            };

            return {
                model,
                actions,
                parts: {
                    // The one that stands in the module's own Home too. Without it, no list: that is another part.
                    Welcome: () =>
                        renderView(
                            PARTS.Welcome,
                            () => listBesideHome() && plain(),
                            () => ({ props: { model, actions } }),
                        ),
                    Sessions: () =>
                        holdsList &&
                        html`<div class="home-list" data-part="home-list">
                            ${!sidebar && html`<${Drawn} name="sessions" />`}
                            <${SessionList} location="home" />
                        </div>`,
                    // The same list with no frame, for a Home that has its own.
                    List: () => holdsList && list(),
                    Shortcuts: () => html`<${PinStrip} />`,
                },
                exclusive: [["Sessions", "List"]],
            };
        },
        (node) => html`<main class="home-view" data-part="home-view">${node}</main>`,
    );
}

/** What a person's own workspace leaves out, so that the app gives another way to it. */
function useLeftOut() {
    const none = { navigation: false, sessions: false, panel: false };
    const [out, setOut] = useState(none);

    const look = () => {
        const next = { ...none };

        if (hasView("workspace")) {
            for (const name in next) {
                next[name] = !drawn(name);
            }
        }

        setOut((now) => (Object.keys(next).every((name) => now[name] === next[name]) ? now : next));
    };

    useLayoutEffect(look);
    useLayoutEffect(() => onDrawn(look), []);

    return out;
}

function App() {
    const state = store.state;
    const leftOut = useLeftOut();
    const boardOver = useRef(null);
    const jumpSlot = useRef(null);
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

    if (walkthroughShown(state)) {
        return html`<${Walkthrough} /><${Notices} />`;
    }

    const inConversation = state.conversationId !== null;
    const rail = listFolded();
    // The sidebar and the splash show only on wide screens (wide.js): narrower, they are not drawn at all. A phone
    // drew the sidebar's session list beside its own, hidden, on each change and each Back.
    const sidebar = WIDE.matches;
    const mobileRail = !sidebar;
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
    const panel = browsing ? "browser" : filing ? "files" : paneling ? "extension" : null;

    // The list, or the page of a rail destination in its place.
    const listWindow = () =>
        sidebarNav
            ? html`<${SidebarNavigation} />`
            : html`<${SidebarList}
                  folded=${rail}
                  canFind=${!placed && !state.missing && Boolean(state.view.conversation)}
              />`;
    const railWindow = () => html`<${RailNav} folded=${rail} />`;

    // The workspace's parts, in the order the app draws them: a person's own workspace (`views.js`) places them.
    const sidebarPart = () => html`<aside class="sidebar window" data-part="sidebar">
        ${
            sidebar &&
            html`<div class="sidebar-clip">${railWindow()}${listWindow()}</div>
                <${Drawn} name="sessions" />
                ${!rail && html`<${ResizeHandle} />`}`
        }
    </aside>`;
    const sessionsPart = () =>
        sidebar &&
        html`<aside class="sidebar window list-only" data-part="sidebar">
            <div class="sidebar-clip">${listWindow()}</div>
            <${Drawn} name="sessions" />
            ${!rail && html`<${ResizeHandle} />`}
        </aside>`;
    const mainPart = () => html`
        <${WidgetSlot} dock="left" />
        <div class=${`pane window ${placed ? "boarded" : ""}`} data-part="pane">
            ${(!inConversation || placed) && html`<${OldWorktreesBar} />`}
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
                    <${Topbar} jumpSlot=${jumpSlot} essential=${leftOut.navigation} />
                    <${Notices} />
                    <${OldWorktreesBar} />
                    ${!TOUCH.matches && html`<${LinkedSessions} />`}
                    ${
                        peeking &&
                        tiles.length > 0 &&
                        !peekColumn &&
                        html`<${PeekStrip} tiles=${tiles} />`
                    }
                    <${Transcript} key=${state.conversationId} jumpSlot=${jumpSlot} />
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
                              : html`<${Home} sidebar=${sidebar} listOut=${leftOut.sessions} />`
            }
            ${(!inConversation || placed) && html`<${Notices} />`}
        </div>
    `;
    const panelPart = () => html`
        ${
            inConversation &&
            html`<${PeekHost}
                shown=${peekColumn}
                tiles=${tiles}
                replaced=${panel || people || placed || !PEEK_WIDE.matches}
            />`
        }
        ${
            !placed &&
            !people &&
            !peekColumn &&
            !state.missing &&
            html`<${PanelHost} key=${state.conversationId} shown=${panel} />`
        }
        ${
            inConversation &&
            html`<${PeopleHost} shown=${people} replaced=${panel || peekColumn || placed || !panelsBeside()} />`
        }
        <${WidgetSlot} dock="right" />
    `;
    const placedPanel = () => html`<${Drawn} name="panel" />${panelPart()}`;
    const barPart = () => mobileRail && html`<${RailNav} mobile=${true} />`;
    const listBeside = sidebar && !rail && !leftOut.sessions;

    return html`<div
        class=${`layout ${inConversation || placed ? "" : "home"} ${browsing ? "browsing" : ""} ${filing ? "filing" : ""} ${paneling ? "paneling" : ""} ${mobileRail && !leftOut.navigation ? "has-mobile-rail" : ""}`}
        data-part="app"
    >
        ${renderView(
            "workspace",
            () => html`${sidebarPart()}${mainPart()}${placedPanel()}${barPart()}`,
            () => ({
                model: {
                    route: state.board
                        ? "board"
                        : page
                          ? "page"
                          : state.family
                            ? "index"
                            : inConversation
                              ? "session"
                              : "home",
                    conversationId: state.conversationId,
                    wide: sidebar,
                    sidebar: sidebar ? (rail ? "folded" : "open") : "none",
                    panel: panel ?? (people ? "people" : peekColumn ? "peeks" : null),
                },
                actions: {
                    open: (id) =>
                        store.state.sessions.some((session) => session.id === id) && navigate(id),
                    home: toSessions,
                    toggleSidebar: () =>
                        sidebar && drawn("sessions") ? toggleList() : toggleSessions(),
                },
                parts: {
                    Main: mainPart,
                    Navigation: () => (sidebar ? railWindow() : barPart()),
                    Sessions: sessionsPart,
                    Sidebar: () => sidebar && sidebarPart(),
                    Panel: placedPanel,
                },
                required: ["Main"],
                exclusive: [
                    ["Sidebar", "Sessions"],
                    // A phone's Sidebar is empty: its Navigation is the bar.
                    ...(sidebar ? [["Sidebar", "Navigation"]] : []),
                ],
            }),
            (node) => html`<i class="workspace-view" hidden></i>${node}`,
        )}
        ${leftOut.panel && panelPart()}
        ${leftOut.navigation && (!inConversation || placed) && html`<${EssentialNav} floating=${true} />`}
        <${Drawer} />
        <${PipHost} />
        <${Sheets}
            sideOccupied=${browsing || filing || paneling || people || peekColumn || state.pipOpen}
            sidebarOpen=${listBeside}
        />
        <${QuoteReplyButton} />
        <${LauncherHost}
            sideOccupied=${browsing || filing || paneling || people || peekColumn || state.pipOpen}
            sidebarOpen=${listBeside}
        />
    </div>
    <${WidgetLayer} />
    <${AssistantHost} />`;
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

        const { height, pageTop, scale } = viewport;
        const typing = document.activeElement?.matches(".pane > .composer-wrap .composer textarea");

        if (typing && scale === 1 && height > 0) {
            // #app stays at 100dvh. A normal resize leaves no gap; ignore small gaps from the browser bars.
            const app = root.getBoundingClientRect();
            const gap = app.height - height;

            if (gap >= 100) {
                // Follow the browser's pan without scrolling the page or following elastic overscroll. Both from the
                // top of the page: iOS scrolls it, and counts that scroll in `offsetTop` too.
                const top = Math.min(gap, Math.max(0, pageTop - (app.top + window.scrollY)));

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

    const win = event.target.closest?.(".window, .widget-box");

    if (!win) {
        return;
    }

    // By the window's part name, as themes know it: `sidebar`, `peeks`, `people-panel`, `browser-panel`, `files-panel`,
    // `extension-panel`, `widgets`.
    const name =
        [
            "widgets",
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

/** The panels are not beside a board, nor an extension's page. */
const besideSession = () => !store.state.board && !store.state.page;

// How each action of the app's runs from its key. `available` says whether this person has it here at all, `when` whether
// it can run now, and `overPage` that its key stays the app's while the built-in browser's page has the keyboard. A `run`
// that gives false leaves the key to the browser.
bindActions({
    choices: () => prefs().keys,
    extensions: extensionLauncherItems,
    assistant: () => (assistantEnabled() ? assistantShortcut() : null),
    actions: {
        "core:previous-session": { overPage: true, run: () => step(-1) },
        "core:next-session": { overPage: true, run: () => step(1) },
        "core:new-session": {
            overPage: true,
            available: () => canSteer() && !scoped(),
            run: newSession,
        },
        "core:sidebar": {
            overPage: true,
            run() {
                // Where a person's own workspace leaves the list out, the drawer has it.
                if (WIDE.matches && !drawn("sessions")) {
                    toggleSessions();
                } else {
                    toggleList();
                }
            },
        },
        "core:browser": {
            overPage: true,
            available: browserAvailable,
            when: () => store.state.conversationId !== null && besideSession(),
            run: toggleBrowser,
        },
        "core:files": { available: filesAvailable, when: besideSession, run: toggleFilesByKey },
        // PiP, the assistant over every screen; not under a sheet, where it would open unseen.
        "core:pip": {
            overPage: true,
            available: pipAvailable,
            when: () => !store.state.sheet,
            run: () => void togglePip(),
        },
        "core:peeks": { available: () => store.state.server?.peeks === true, run: togglePeeks },
        "core:next-widget": { available: widgetsAvailable, run: () => nextWidget() },
        "core:thinking": {
            run: () => void notify("info", `Show thinking: ${thinkingName(toggleThinking())}.`),
        },
        // The browser's own find misses the messages the transcript does not draw.
        "core:find": {
            when: () => store.state.view.conversation && !store.state.launcher && besideSession(),
            run: () => void openSheet({ type: "find" }),
        },
        // Into the message box in view: PiP's while it is open, else the session's.
        "core:dictation": {
            overPage: true,
            available: voiceAvailable,
            when: () => !store.state.sheet && !store.state.launcher,
            run: toggleDictation,
        },
    },
});

/** Whether the keys go to a field that records a shortcut (App settings, Keyboard shortcuts), which takes them instead. */
const recordingKeys = (event) => event.target?.closest?.('[data-recording="true"]') != null;

// Assistant mode's shortcut, before any field, button, or list sees the keys (capture): a combination it allows, such
// as Alt+Enter or Ctrl+Alt+J, must not send a message or move a selection. Its own keys never go further.
addEventListener(
    "keydown",
    (event) => {
        if (event.isComposing || recordingKeys(event) || walkthroughShown()) {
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

    // The walkthrough stands alone: nothing opens unseen behind it.
    if (event.defaultPrevented || !store.state.me || walkthroughShown()) {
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

    // The actions whose keys a person can change, the app's and extensions' (`keys.js`).
    if (
        runKey(event, {
            typing: typingIn(event.target),
            covered: Boolean(store.state.sheet || store.state.launcher),
        })
    ) {
        return;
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
            '.layout [aria-modal="true"]:is(.files-tile, .browser, .ext-panel):not(.leaving)',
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
startHistory({ home: !WIDE.matches || TOUCH_WIDE.matches });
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

    // Files opened by the page's first gesture has no history entry yet: `back.js` waits for a tap.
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

function viewOnlyChanged(before, after) {
    if (before === after || before.view === after.view) {
        return false;
    }

    for (const key in after) {
        if (key !== "view" && !Object.is(before[key], after[key])) {
            return false;
        }
    }

    for (const key in before) {
        if (!(key in after)) {
            return false;
        }
    }

    return true;
}

// Coalesce view-only paints into a macrotask while streaming in Changes so buffered SSE deltas
// yield to input, paint, and diff fetches without altering store updates or event ordering.
function canCoalesceStreamPaint(before, after) {
    return (
        viewOnlyChanged(before, after) &&
        filesShown(after) &&
        after.filesTab === "changes" &&
        !after.board &&
        after.page === null &&
        !after.family &&
        after.conversationId !== null &&
        before.view.conversation?.id === after.conversationId &&
        after.view.conversation?.id === after.conversationId &&
        before.view.live?.busy === true &&
        after.view.live?.busy === true &&
        before.view.entries === after.view.entries &&
        before.view.order === after.view.order &&
        before.view.branch === after.view.branch &&
        before.view.agent?.cwd === after.view.agent?.cwd &&
        (before.view.approvals?.length ?? 0) === 0 &&
        (after.view.approvals?.length ?? 0) === 0
    );
}

const root = document.getElementById("app");
let queued = false;
let delayed = 0;
let lastState = store.state;
let chatLaunch = null;

const draw = () => {
    queued = false;

    if (delayed !== 0) {
        clearTimeout(delayed);
        delayed = 0;
    }

    render(html`<${App} />`, root);
};

startKeyboardViewport(root);

store.subscribe((state) => {
    const previous = lastState;

    lastState = state;

    if (queued) {
        return;
    }

    if (canCoalesceStreamPaint(previous, state)) {
        if (delayed === 0) {
            delayed = setTimeout(draw, 0);
        }

        return;
    }

    if (delayed !== 0) {
        clearTimeout(delayed);
        delayed = 0;
    }

    queued = true;
    queueMicrotask(draw);
});
render(html`<${App} />`, root);
// Back or forward between two addresses with no session changes nothing in the store.
addEventListener("popstate", () => queueMicrotask(draw));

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

launchWidget();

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
