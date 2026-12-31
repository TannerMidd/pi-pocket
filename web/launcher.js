// The launcher, after Omarchy's Walker: one box for sessions, actions, and themes. Mod+K opens it anywhere. Arrowing
// onto a theme shows it at once; Enter keeps it, Escape goes back. Start with > for actions only, @ for sessions, # for
// themes.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { folderColor } from "./avatar.js";
import { COMMAND_TITLE } from "./command-bindings.js";
import { boundCommand, extensionLauncherItems, sessionWords } from "./extension-ui.js";
import { workersAvailable } from "./delegation.js";
import { widgetsAvailable } from "./media.js";
import { canCustomize, startCustomizing } from "./customize.js";
import { openFind } from "./find-open.js";
import { useDragToClose } from "./gestures.js";
import { actionKeys, keyNames } from "./keys.js";
import { modelRefreshAvailable, refreshModels } from "./model-refresh.js";
import { openWalkthrough } from "./onboarding.js";
import { listRow, replaces, screenBody, screenRows, useScreenIds } from "./screen-view.js";
import { behaviorSlot, screenInfo } from "./screens.js";
import { finishedUnseen } from "./seen.js";
import { openActions } from "./session-actions.js";
import { DraftLabel } from "./session-draft.js";
import { markRead, sessionStatus, setArchived, visitNow } from "./sessions.js";
import { branchAvailable, headLabel } from "./sheets/branch.js";
import { recentLabels } from "./sheets/folder.js";
import { galleryAvailable } from "./sheets/gallery.js";
import { piSessionsAvailable } from "./sheets/pi-sessions.js";
import {
    actions,
    attempt,
    api,
    canSteer,
    canToggleTurns,
    collab,
    isUnread,
    navigate,
    notify,
    openSheet,
    scoped,
    sessionUnread,
    setUnread,
    signOut,
    openId,
    store,
    viewSynced,
    workspaceOrder,
    worktreeReleasedOf,
} from "./store.js";
import {
    BASE_LOOK,
    chooseLook,
    folderPaletteIds,
    isPinned,
    listFolded,
    lookIds,
    paletteOf,
    prefs,
    preview,
    setPrefs,
    themeIds,
    themeVars,
    thinkingName,
    togglePin,
    toggleList,
    toggleThinking,
    varsStyle,
} from "./theme.js";
import { chooseViews, screenChoicesOf } from "./view-choices.js";
import { hasLayers, viewKey } from "./views.js";
import { WIDE } from "./wide.js";
import { trustAvailable } from "./trust.js";
import { isFavorite, loadWidgets, openThisWidget, widgetList } from "./widget-open.js";
import {
    APPLE,
    BOTTOM_SHEETS,
    copyText,
    html,
    Icon,
    Keys,
    Marked,
    scrimPress,
    shortPath,
    timeAgo,
    useLayerViewport,
} from "./ui.js";

/** How far a letter that does not begin a word may be from the one before it, in a match that is not contiguous. */
const MAX_GAP = 3;

/**
 * How well `query` matches `text` as a subsequence: null for no match, else a score (higher is better) and the matched
 * places. Runs of letters, letters at word starts, and an early first letter count for more. Letters scattered through a
 * text must stay close (within a few characters) or begin a word, so "files" does not match "fix the login loop".
 */
function fuzzy(text, query) {
    if (query === "") {
        return { score: 0, hits: [] };
    }

    const hay = text.toLowerCase();
    const plain = hay.indexOf(query);

    if (plain !== -1) {
        const start = plain === 0 || /[\s/._-]/.test(hay[plain - 1]);

        return {
            score: 100 + query.length * 4 - plain + (start ? 30 : 0),
            hits: Array.from({ length: query.length }, (_, index) => plain + index),
        };
    }

    const hits = [];
    let score = 0;
    let from = 0;

    for (const char of query) {
        if (char === " ") {
            continue;
        }

        const at = hay.indexOf(char, from);

        if (at === -1) {
            return null;
        }

        const run = hits.length > 0 && hits[hits.length - 1] === at - 1;
        const start = at === 0 || /[\s/._-]/.test(hay[at - 1]);

        if (hits.length > 0 && !start && at - from > MAX_GAP) {
            return null;
        }

        score += 1 + (run ? 5 : 0) + (start ? 8 : 0) - Math.min(at - from, 10) * 0.3;
        hits.push(at);
        from = at + 1;
    }

    return { score, hits };
}

/** The actions that make sense here, as launcher items. */
function actionItems() {
    const { view, conversationId, me, folderFavorites, server } = store.state;
    const conversation = conversationId !== null ? view.conversation : null;
    const session = conversation?.kind === "session";
    const steer = canSteer();
    // While take turns is on, the session's settings are the driver's (as in the menu).
    const driving = !view.turns?.on || view.turns.driver === me?.id;
    const canStart = steer && !scoped();
    const sessionEntry = session
        ? store.state.sessions.find((each) => each.id === conversation.id)
        : null;
    const hasUnread =
        Boolean(sessionEntry) &&
        !sessionEntry.archived &&
        (isUnread(conversation.id) ||
            finishedUnseen(sessionEntry) ||
            (collab() && sessionUnread(sessionEntry)));
    // The folder a session starts in "here": the one the open session works in. Issue #96, reported by @poncardasm.
    const here = view.agent?.cwd ?? conversation?.cwd ?? null;
    const releasedWorktree = worktreeReleasedOf(conversationId);
    const released = Boolean(releasedWorktree);
    // As the folder picker names them: folders of one name get their parent's too.
    const favoriteNames = recentLabels(folderFavorites, server?.home);
    // What extensions' browser modules added (`extension-ui.js`), and where the app keeps a place for one of them.
    const added = extensionLauncherItems(true).filter((item) => item.listed);
    const row = (item) => item && { ...item, action: item.id };
    const placed = new Set();
    // What the open session's own menu does with these, the owner's change of it too (`session-actions.js`).
    const action = openActions();

    /** One of them as a row: `usual` while nobody changed it, else in its own words. It is found by the usual ones too. */
    const own = (now, usual) =>
        !now
            ? usual
            : {
                  ...usual,
                  run: now.run,
                  ...(now.changed && {
                      key: `action:${usual.label}`,
                      label: now.label,
                      detail: now.hint ?? usual.detail,
                      keywords: `${usual.label} ${usual.keywords ?? ""}`,
                      saysAll: true,
                  }),
              };

    const place = (id) => {
        placed.add(id);

        return row(added.find((item) => item.id === id));
    };

    const archive = action("archive") ?? action("unarchive");
    const archived = archive ? archive.intent === "unarchive" : conversation?.archived;

    // Only navigation marked here may be handed to a results view. Effects, management, recovery and
    // other modules' commands stay with the host, including any new action unless explicitly marked.
    const list = [
        canStart && {
            label: "New session",
            navigation: true,
            icon: "plus",
            action: "core:new-session",
            run: () => openSheet({ type: "cwd", mode: "new" }),
        },
        canStart &&
            here !== null &&
            !released &&
            // A subagent's conversation has no such menu, and can work in another folder than its session.
            own(sessionEntry?.cwd === here ? action("new-here") : null, {
                label: "New session here",
                detail: shortPath(here, server?.home),
                keywords: "in this folder",
                icon: "plus",
                run: () =>
                    attempt(async () => {
                        const created = await actions.createSession(here);

                        navigate(created.id);
                    }),
            }),
        piSessionsAvailable() && {
            label: "Continue a Pi session",
            navigation: true,
            detail: "from Pi in the terminal",
            icon: "terminal",
            run: () => openSheet({ type: "pi-sessions" }),
        },
        conversationId !== null && {
            label: "All sessions",
            navigation: true,
            detail: "home",
            icon: "home",
            run: () => navigate(null),
        },
        WIDE.matches && {
            label: listFolded() ? "Unfold the sidebar" : "Fold the sidebar",
            icon: "sidebar",
            action: "core:sidebar",
            run: toggleList,
        },
        {
            label: "Appearance",
            detail: "theme, layout, display",
            keywords: "colors tiling motion text size thinking reply speed",
            icon: "palette",
            run: () => openSheet({ type: "appearance" }),
        },
        WIDE.matches && {
            label: prefs().tiling ? "Turn tiling off" : "Turn tiling on",
            detail: "gaps and window borders",
            icon: "swatch",
            run: () => setPrefs({ tiling: !prefs().tiling }),
        },
        place("core:peeks"),
        {
            label: prefs().showThinking === "off" ? "Show thinking" : "Hide thinking",
            detail: "thoughts folded or open",
            keywords: "thoughts reasoning",
            icon: "sparkle",
            action: "core:thinking",
            run: () => {
                const mode = toggleThinking();

                notify("info", `Show thinking: ${thinkingName(mode)}.`);
            },
        },
        {
            label: prefs().speed ? "Hide reply speed" : "Show reply speed",
            keywords: "tokens ttft fast",
            icon: "pulse",
            run: () => setPrefs({ speed: !prefs().speed }),
        },
        conversation &&
            steer && {
                label: "Switch model",
                navigation: true,
                icon: "sparkle",
                run: () => openSheet({ type: "model" }),
            },
        store.state.me?.role === "owner" &&
            store.state.server?.defaultModel !== undefined && {
                label: "Default model",
                detail: "fallback for new sessions",
                keywords: "owner project global",
                icon: "sparkle",
                run: () => openSheet({ type: "model", id: "default", forDefault: true }),
            },
        place("core:artifacts"),
        place("core:next-widget"),
        place("core:all-artifacts"),
        conversation &&
            branchAvailable() && {
                label: "Switch branch",
                navigation: true,
                detail: `on ${headLabel(view.branch)}`,
                icon: "fork",
                run: () => openSheet({ type: "branch" }),
            },
        conversation &&
            collab() && {
                label: "Chat with people here",
                navigation: true,
                icon: "chat",
                run: () => openSheet({ type: "chat" }),
            },
        conversation && {
            label: "Find in this session",
            navigation: true,
            keywords: "search messages",
            icon: "search",
            action: "core:find",
            run: () => openFind(),
        },
        conversation &&
            collab() &&
            canToggleTurns() && {
                label: view.turns?.on ? "Turn off take turns" : "Take turns",
                detail: view.turns?.on
                    ? "anyone here can send to Pi again"
                    : "one person drives Pi at a time",
                icon: "users",
                run: () => attempt(() => actions.turns(view.turns?.on ? "off" : "on")),
            },
        session &&
            steer && {
                label: "Rename session",
                navigation: true,
                icon: "sparkle",
                run: () => openSheet({ type: "rename" }),
            },
        session &&
            canStart &&
            !released &&
            own(action("fork"), {
                label: "Fork session",
                detail: "up to the last reply",
                icon: "fork",
                run: () =>
                    attempt(async () => {
                        const created = await actions.forkSession(conversation.id);

                        navigate(created.id);
                        notify("info", "Opened the fork. The original is unchanged.");
                    }),
            }),
        place("core:plan"),
        session && {
            label: isPinned(conversation.id) ? "Unpin from the top" : "Pin to the top",
            detail: "this browser",
            icon: "pin",
            run: () => togglePin(conversation.id),
        },
        hasUnread
            ? {
                  label: "Mark read",
                  detail: "this browser",
                  icon: "check",
                  run: () => markRead([sessionEntry]),
              }
            : session && {
                  label: "Mark unread",
                  detail: "this browser",
                  icon: "chat",
                  run: () => {
                      setUnread(conversation.id, true);
                      navigate(null);
                  },
              },
        !released && conversation?.worktree && steer
            ? {
                  label: "Worktree",
                  detail: conversation.worktree.branch,
                  keywords: "git branch",
                  icon: "fork",
                  run: () => openSheet({ type: "worktree" }),
              }
            : releasedWorktree && steer
              ? {
                    label: "Worktree",
                    detail: `released · ${releasedWorktree.branch}`,
                    keywords: "git branch released",
                    icon: "fork",
                    run: () => openSheet({ type: "worktree" }),
                }
              : conversation &&
                steer &&
                driving &&
                !scoped() &&
                !released && {
                    label: "Working directory",
                    navigation: true,
                    detail: shortPath(view.agent?.cwd, server?.home),
                    keywords: "folder cwd",
                    icon: "folder",
                    run: () => openSheet({ type: "cwd", mode: "change" }),
                },
        conversation &&
            trustAvailable() && {
                label: "Project trust",
                detail: "the project's own skills and model settings",
                icon: "shield",
                run: () => openSheet({ type: "trust" }),
            },
        session &&
            steer &&
            driving && {
                label: "Instructions for Pi",
                navigation: true,
                detail: view.agent?.instructions ? "on" : "none",
                keywords: "prompt system",
                icon: "sparkle",
                run: () => openSheet({ type: "instructions" }),
            },
        conversation &&
            steer &&
            driving && {
                label: "Compact context",
                navigation: true,
                detail: "summarize older messages",
                icon: "sparkle",
                run: () => openSheet({ type: "compact" }),
            },
        conversation &&
            steer &&
            driving && {
                label: "New context",
                navigation: true,
                detail: "Pi starts fresh; history stays",
                keywords: "reset clear",
                icon: "reload",
                run: () => openSheet({ type: "reset" }),
            },
        place("core:memory"),
        place("core:watch"),
        conversation && {
            label: "Export as Markdown",
            detail: "the whole history",
            keywords: "download",
            icon: "external",
            run: () => {
                const link = document.createElement("a");

                link.href = `/api/c/${conversation.id}/export`;
                link.download = "";
                link.click();
            },
        },
        place("core:schedules"),
        conversation && {
            label: "Copy link to this session",
            icon: "external",
            run: () => copyText(location.href).then(() => notify("info", "Link copied.")),
        },
        here !== null && {
            label: "Copy folder path",
            detail: shortPath(here, server?.home),
            keywords: "cwd directory",
            icon: "copy",
            run: () =>
                copyText(here).then(
                    () => notify("info", "Copied the folder path."),
                    () => notify("error", "Could not copy the folder path."),
                ),
        },
        conversation && {
            label: "Session menu",
            icon: "more",
            run: () => openSheet({ type: "menu" }),
        },
        session &&
            steer &&
            own(archive, {
                label: archived ? "Unarchive session" : "Archive session",
                icon: "archive",
                run: () => setArchived([conversation.id], !conversation.archived),
            }),
        place("core:pip"),
        place("core:assistant"),
        place("core:assistant-setup"),
        {
            label: "Pocket Models",
            detail: "local models on this server",
            keywords: "hush pippen voice pulse nano lancet guard download setup assistant",
            icon: "download",
            run: () => openSheet({ type: "models" }),
        },
        {
            label: "Activity",
            navigation: true,
            detail: "what runs and what waits",
            icon: "pulse",
            run: () => openSheet({ type: "activity" }),
        },
        {
            label: "Tools",
            detail: "panels, widgets, and extensions",
            icon: "grid",
            run: () => openSheet({ type: "tools" }),
        },
        place("core:running"),
        place("core:background"),
        place("core:subagents"),
        collab() && {
            label: "Notifications",
            keywords: "approvals chat finished alerts push",
            icon: "pulse",
            run: () => openSheet({ type: "notifications" }),
        },
        place("core:webhooks"),
        me?.role === "owner" && {
            label: "Providers",
            keywords: "sign in api key models",
            icon: "key",
            run: () => openSheet({ type: "providers" }),
        },
        me?.role === "owner" && {
            label: "Worktrees",
            detail:
                server?.worktreesEnabled === false
                    ? "new worktrees off"
                    : !workersAvailable()
                      ? "new worktrees on"
                      : server?.worktreeCleanupOnComplete === false
                        ? "new worktrees on · worker cleanup off"
                        : "new worktrees on · worker cleanup on",
            keywords: "git worktree settings allow cleanup release",
            icon: "fork",
            run: () => openSheet({ type: "worktree" }),
        },
        modelRefreshAvailable() && {
            label: "Refresh models",
            detail: store.state.modelRefresh.loading ? "refresh in progress" : undefined,
            keywords: "reload providers",
            icon: "reload",
            run: refreshModels,
        },
        { label: "Extensions", icon: "shield", run: () => openSheet({ type: "extensions" }) },
        me?.role === "owner" && {
            label: "Set up features",
            keywords: "walkthrough onboarding welcome turn on off extensions",
            icon: "sparkle",
            run: openWalkthrough,
        },
        canCustomize() && {
            label: "Customize Pi Pocket with Pi",
            keywords: "change make build view layout extension plugin modify app",
            icon: "sparkle",
            run: () => attempt(() => startCustomizing()),
        },
        galleryAvailable() && {
            label: "Find extensions",
            keywords: "gallery browse install drop-ins",
            icon: "search",
            run: () => openSheet({ type: "gallery" }),
        },
        { label: "Spend", icon: "pulse", run: () => openSheet({ type: "spend" }) },
        collab()
            ? {
                  label: "People and invites",
                  icon: "users",
                  run: () => openSheet({ type: "people" }),
              }
            : {
                  label: "Sign in another device",
                  icon: "users",
                  run: () => openSheet({ type: "invite" }),
              },
        {
            label: "Keyboard shortcuts",
            icon: "keyboard",
            keys: "?",
            run: () => openSheet({ type: "shortcuts" }),
        },
        {
            label: "Your name",
            detail: me?.name,
            icon: "users",
            run: () => openSheet({ type: "name" }),
        },
        me?.role === "owner" &&
            server?.supervised && {
                label: "Restart server",
                detail: "running work resumes",
                icon: "reload",
                run: () =>
                    attempt(async () => {
                        await api("restart", {});
                        notify("info", "Restarting. Running work continues after the restart.");
                    }),
            },
        { label: "Sign out", detail: "this browser", icon: "logout", run: signOut },
        // The other modules' actions.
        ...added.filter(({ id }) => !placed.has(id)).map(row),
        // Last: a list that is cut keeps the actions above, however many favorites there are (up to 100).
        ...(canStart
            ? folderFavorites.map((path, index) => ({
                  key: `action:new-favorite:${path}`,
                  label: `New session in ${favoriteNames[index]}`,
                  detail: shortPath(path, server?.home),
                  icon: "star",
                  run: () =>
                      attempt(async () => {
                          const created = await actions.createSession(path);

                          navigate(created.id);
                      }),
              }))
            : []),
    ];

    // The keys as the person has them now (`keys.js`), extensions' too.
    const keys = new Map(actionKeys().map(({ id, key }) => [id, key && keyNames(key).join(" ")]));

    return list.filter(Boolean).flatMap((item) => {
        const usual = {
            ...item,
            keys: item.action ? keys.get(item.action) || item.hint : item.keys,
            kind: "action",
            key: item.key ?? `action:${item.label}`,
            text: `${item.label} ${item.detail ?? ""} ${item.keywords ?? ""}`,
        };
        const command =
            item.command ??
            (item.action === "core:find" && boundCommand(item.action, "launcher", item.label));

        // The changed action is always a host row. Match on the original, not on the destination's name:
        // typing that must still go to its own row. Leave all shortcuts and the original alongside it.
        return command
            ? [
                  {
                      kind: "action",
                      key: `bound:${item.action}`,
                      text: usual.text,
                      matchLength: item.label.length,
                      label: command.label,
                      bound: command.run,
                      saysAll: true,
                      icon: item.icon,
                      iconPath: item.iconPath,
                  },
                  {
                      ...usual,
                      bound: command.original,
                      matchLength: item.label.length,
                      label: `${item.label} (original)`,
                      saysAll: true,
                  },
              ]
            : [usual];
    });
}

export function launchSession(id) {
    const { launcher, conversationId } = store.state;

    // Keep the launcher in charge until navigation closes the old sheet. Otherwise the sheet
    // restores its opener and the launcher's focus guard pulls focus back into search.
    navigate(id);

    if (launcher) {
        // A cached session mounts before the browser blurs the inert launcher. Its composer
        // must not mistake this search box for another field where the person is still typing.
        const active = document.activeElement;

        if (id !== conversationId && active?.matches(".launcher input")) {
            active.blur();
        }

        store.set({ launcher: false });
    }
}

function sessionItems() {
    const { sessions, server } = store.state;
    // The launcher includes every visible session, even without a numbered sidebar shortcut.
    const numbers = new Map(workspaceOrder().map((session, index) => [session.id, index]));

    return sessions.map((session) => {
        const number = numbers.get(session.id) ?? -1;
        const waiting = session.waiting ? sessionStatus(session, {}).text : null;
        // Words extensions give it (`pocket.sessionSearch`), such as tags: matched after the title and folder.
        const words = sessionWords(session);

        return {
            kind: "session",
            session,
            key: `session:${session.id}`,
            label: session.title ?? "New session",
            detail: shortPath(session.cwd, server?.home),
            status:
                [
                    session.id === openId() ? "Current" : null,
                    waiting ?? (session.busy ? "Working" : null),
                    worktreeReleasedOf(session) ? "Released" : null,
                    session.archived ? "Archived" : null,
                ]
                    .filter(Boolean)
                    .join(" · ") || timeAgo(session.updatedAt),
            text: `${session.title ?? "New session"} ${shortPath(session.cwd, server?.home)}${words.length > 0 ? ` ${words.join(" ")}` : ""}`,
            words,
            keys: number >= 0 && number < 9 ? `Alt ${number + 1}` : undefined,
            rank: session.archived ? -20 : number < 0 ? -10 : -number * 0.01,
            folder: folderColor(session.cwd),
            tone: session.waiting ? "waiting" : session.busy ? "working" : "quiet",
        };
    });
}

/** Theme folders that change the look, as launcher items: no preview (their stylesheets load when chosen). */
function lookItems() {
    const vars = themeVars(paletteOf());

    return lookIds()
        .map(
            (id) =>
                store.state.themeList?.find((each) => each.id === id && each.usable) ??
                (id === BASE_LOOK ? { id, name: "Pocket", builtIn: true } : null),
        )
        .filter(Boolean)
        .map((look) => ({
            kind: "theme",
            key: `look:${look.id}`,
            label: look.name,
            detail: look.builtIn ? "theme, built in" : "theme",
            text: `theme ${look.name} ${look.id}`,
            look: look.id,
            vars,
        }));
}

function themeItems() {
    const desktop = store.state.desktopTheme;
    const ids = [...(desktop ? ["desktop"] : []), ...themeIds(), ...folderPaletteIds()];

    return [
        ...lookItems(),
        ...ids.map((id) => {
            const palette = paletteOf(id);
            const name = id === "desktop" ? `Desktop · ${palette.name}` : palette.name;

            return {
                kind: "theme",
                key: `theme:${id}`,
                label: name,
                detail:
                    id === "desktop"
                        ? "follows your Omarchy theme"
                        : palette.colors.mode === "light"
                          ? "light"
                          : "dark",
                text: `theme ${name} ${id}`,
                theme: id,
                vars: themeVars(palette),
            };
        }),
    ];
}

/** Saved widgets, found by name: favorites show before anything is typed. */
function widgetItems(needle) {
    return (widgetList() ?? [])
        .filter((item) => needle !== "" || isFavorite(item.id))
        .map((item) => ({
            kind: "widget",
            key: `widget:${item.id}`,
            label: item.name,
            text: item.name,
            icon: isFavorite(item.id) ? "star" : "widget",
            rank: isFavorite(item.id) ? 2 : 0,
            run: () => openThisWidget(item.id),
        }));
}

const GROUP_NAMES = {
    session: "Sessions",
    widget: "Widgets",
    action: "Actions",
    theme: "Themes",
};
const PREFIXES = { ">": "action", "@": "session", "#": "theme" };

/** Hits in one displayed field, without changing the text or score used by the fuzzy matcher. */
function fieldHits(hits, start, length) {
    return hits.filter((at) => at >= start && at < start + length).map((at) => at - start);
}

/** Keep the distinguishing end of a long folder path; a match in the hidden prefix uses the full path instead. */
function resultDetail(item, hits) {
    const text = item.detail ?? "";

    if (item.kind !== "session") {
        return { text, hits };
    }

    const end = text.lastIndexOf("/");
    const start = text.lastIndexOf("/", end - 1) + 1;

    if (text.length < 32 || start < 3 || hits.some((at) => at < start)) {
        return { text, hits };
    }

    const prefix = text.startsWith("~/") ? "~/…/" : text.startsWith("/") ? "/…/" : "…/";

    return {
        text: prefix + text.slice(start),
        hits: hits.map((at) => prefix.length + at - start),
    };
}

const launcher = screenInfo("core", "panel", "launcher");
const ordinary = (item) => item.kind !== "action" || item.navigation === true;

// A press may race a change of access, widgets, themes or available actions. Never accept an
// arbitrary route or command id, and never run a different command in place of a retired one.
function available(item, needle) {
    switch (item.kind) {
        case "session":
            return store.state.sessions.some((row) => row.id === item.session.id);
        case "action":
            return actionItems().some((row) => row.navigation && row.key === item.key);
        case "widget":
            return widgetItems(needle).some((row) => row.key === item.key);
        case "theme":
            return themeItems().some((row) => row.key === item.key);
        default:
            return false;
    }
}

const optionId = (item) => `launcher-option-${encodeURIComponent(item.key)}`;

export function Launcher({ leaving, returnTo, over = null }) {
    const [query, setQuery] = useState("");
    const [pick, setPick] = useState(0);
    const [announcement, setAnnouncement] = useState("");
    const input = useRef(null);
    const list = useRef(null);
    const dialog = useRef(null);
    const chosen = useRef(false);
    const hovered = useRef(null);
    const idOf = useScreenIds();
    const drawing = viewKey(launcher.target);
    const custom = Boolean(drawing);
    const replacement = replaces("launcher", "panel");
    // A layer can choose a result too. It leaves the rows, their order and the keys as they are.
    const guarded = custom || hasLayers(launcher.target);
    const choices = screenChoicesOf(launcher.target);
    const redirects = choices.includes(behaviorSlot(launcher.target));

    useLayerViewport(dialog);

    // Phones: a sheet from the bottom edge, which drags back down to close, as the app's other sheets do.
    useDragToClose(dialog, {
        dir: "down",
        onClose: () => store.set({ launcher: false }),
        enabled: BOTTOM_SHEETS.matches,
    });

    const prefix = PREFIXES[query[0]];
    const needle = (prefix ? query.slice(1) : query).trim().toLowerCase();
    const { sessions, view, conversationId } = store.state;

    const groups = useMemo(() => {
        const all = [
            ...(prefix === undefined || prefix === "session" ? sessionItems() : []),
            ...(prefix === undefined ? widgetItems(needle) : []),
            ...(prefix === undefined || prefix === "action" ? actionItems() : []),
            ...((prefix === undefined && needle !== "") || prefix === "theme" ? themeItems() : []),
        ];
        const scored = [];

        for (const item of all) {
            const match = fuzzy(item.text, needle);

            if (!match) {
                continue;
            }

            // Themes begin with "theme ". A redirected command matches only the source, not its added label.
            const length = item.matchLength ?? item.label.length;
            const hits = fieldHits(match.hits, item.kind === "theme" ? 6 : 0, length);
            const detailHits =
                item.kind === "theme"
                    ? []
                    : fieldHits(match.hits, length + 1, (item.detail ?? "").length);
            const detail = resultDetail(item, detailHits);
            const matchNote =
                match.hits.length > 0 && hits.length === 0 && detailHits.length === 0
                    ? item.kind === "theme"
                        ? "Theme name or ID match"
                        : (item.words?.find((word) => word.includes(needle)) ?? "Keyword match")
                    : null;

            scored.push({
                ...item,
                score: match.score + (item.rank ?? 0),
                hits,
                fullDetail: item.detail,
                detail,
                matchNote,
            });
        }

        const byKind = new Map();

        for (const item of scored) {
            if (!byKind.has(item.kind)) {
                byKind.set(item.kind, []);
            }

            byKind.get(item.kind).push(item);
        }

        const out = [...byKind.entries()].map(([kind, items]) => {
            if (needle !== "") {
                items.sort((a, b) => b.score - a.score);
            }

            const limit =
                needle === "" && prefix === undefined ? (kind === "session" ? 6 : 10) : 40;

            return {
                kind,
                items: items.slice(0, limit),
                total: items.length,
                best: items[0]?.score ?? 0,
            };
        });

        // Preserve group-first ranking: with a query the best group's matches come first.
        if (needle !== "") {
            out.sort((a, b) => b.best - a.best);
        }

        return out;
    }, [
        needle,
        prefix,
        sessions,
        view.conversation,
        view.schedules,
        view.artifacts,
        visitNow(),
        viewSynced(conversationId),
        store.state.connection,
        store.state.streamId,
        store.state.sheet,
        store.state.board,
        store.state.page,
        store.state.missing,
        view.agent?.cwd,
        view.plan?.on,
        view.turns,
        view.branch,
        WIDE.matches,
        store.state.themeList,
        conversationId,
        store.state.pinned,
        store.state.unread,
        store.state.peekSeen,
        store.state.chatRead,
        store.state.chatReads,
        store.state.browserOpen,
        store.state.filesOpen,
        store.state.desktopTheme,
        store.state.appearance,
        store.state.me,
        store.state.server,
        store.state.folderFavorites,
        store.state.extensionsRev,
        store.state.widgetIndex,
        store.state.widgetFavorites,
    ]);

    useEffect(() => {
        // Only where widgets are on: the list is one request, and a failed one shows no widgets.
        if (!leaving && widgetsAvailable()) {
            loadWidgets()?.catch(() => {});
        }
    }, [leaving]);

    const flat = useMemo(() => groups.flatMap((group) => group.items), [groups]);
    const positions = useMemo(() => new Map(flat.map((item, i) => [item, i])), [flat]);
    const mounted = useMemo(() => new WeakMap(), [flat]);
    const index = Math.min(pick, Math.max(0, flat.length - 1));
    const selected = flat[index];
    const recent =
        needle === "" && prefix === undefined
            ? groups.find((group) => group.kind === "session")
            : null;

    const limitedRecent = recent && recent.total > recent.items.length;

    // Focus after inert is removed, not in a pending passive effect. LauncherHost keys every logical opening,
    // including a same-task reopen, so query, selection, and the theme commit flag cannot leak across openings.
    // Issue #62, reported by @arunsathiya.
    useLayoutEffect(() => {
        if (leaving) {
            return;
        }

        const overlay = input.current?.closest(".launcher-overlay");
        const parent = overlay?.parentElement;
        const blocked = new Map();
        // Touch screens: the launcher takes focus, not its field, so no keyboard covers the results; a tap on the
        // field brings it up. As Sheet does.
        const home = matchMedia("(pointer: coarse)").matches ? dialog.current : input.current;

        const restore = (child, { attribute, value }) => {
            if (value === null) {
                child.removeAttribute(attribute);
            } else {
                child.setAttribute(attribute, value);
            }
        };

        const rememberOwners = (records) => {
            for (const record of records) {
                const owner = blocked.get(record.target);

                if (record.type === "attributes" && record.attributeName === owner?.attribute) {
                    owner.value = record.target.getAttribute(owner.attribute);
                }
            }
        };

        const isolate = (records = []) => {
            rememberOwners([...records, ...owners.takeRecords()]);
            // Do not observe our own isolation writes. Retained layers can change their state while blocked.
            owners.disconnect();

            for (const record of records) {
                for (const child of record.removedNodes) {
                    if (blocked.has(child)) {
                        restore(child, blocked.get(child));
                        blocked.delete(child);
                    }
                }
            }

            for (const child of parent?.children ?? []) {
                if (child === overlay || child.classList.contains("launcher-overlay")) {
                    continue;
                }

                if (!blocked.has(child)) {
                    // Native inert is costly on a sidebar with thousands of controls. The large primary windows
                    // are hidden from AT instead; the overlay and focus guard block pointer and keyboard access.
                    const attribute = child.matches(".sidebar, .pane") ? "aria-hidden" : "inert";

                    blocked.set(child, { attribute, value: child.getAttribute(attribute) });
                }

                const { attribute } = blocked.get(child);

                child.setAttribute(attribute, attribute === "aria-hidden" ? "true" : "");
                owners.observe(child, { attributes: true, attributeFilter: [attribute] });
            }
        };

        const keepFocus = (event) => {
            if (!overlay?.contains(event.target)) {
                home?.focus({ preventScroll: true });
            }
        };

        const owners = new MutationObserver(isolate);
        const observer = new MutationObserver(isolate);

        // Move focus out before hiding its old ancestor from AT (Chromium rejects aria-hidden on focused content).
        document.addEventListener("focusin", keepFocus);
        home?.focus({ preventScroll: true });
        isolate();

        if (parent) {
            observer.observe(parent, { childList: true });
        }

        return () => {
            rememberOwners(owners.takeRecords());
            observer.disconnect();
            owners.disconnect();
            document.removeEventListener("focusin", keepFocus);

            for (const [child, owner] of blocked) {
                restore(child, owner);
            }

            if (!chosen.current) {
                preview(null);
            }

            // Waiting for unmount would lose the first keystroke in the underlying sheet, picker or composer.
            const active = document.activeElement;
            const lost =
                active === null ||
                active === document.body ||
                active === input.current ||
                active === dialog.current ||
                Boolean(overlay?.contains(active));
            const sheet = document.querySelector(
                '.sheet-host:not(.leaving, [data-navigation="sidebar"], [data-navigation="beside"]) :is(.sheet, .pop-menu)',
            );
            // Sheet and usePicker skip initial focus if the shell already has it.
            const touch = matchMedia("(pointer: coarse)").matches;
            const field = touch
                ? null
                : sheet?.querySelector("[autofocus], .pop-menu-search input");
            const opener = sheet?.contains(returnTo)
                ? returnTo
                : (field ?? sheet?.querySelector(".pop-menu-list") ?? sheet ?? returnTo);
            const back =
                opener && opener !== document.body
                    ? opener
                    : document.querySelector(
                          ".pane .composer :is(textarea, [data-composer-input]), .splash-launcher",
                      );

            // A new launcher or a destination that already took focus keeps it.
            if (
                !store.state.launcher &&
                lost &&
                back?.isConnected &&
                typeof back.focus === "function" &&
                !(touch && back.matches("input, textarea, [contenteditable]"))
            ) {
                back.focus({ preventScroll: true });
            }
        };
    }, [leaving]);
    useEffect(() => {
        if (leaving) {
            if (!chosen.current) {
                preview(null);
            }

            return;
        }

        preview(selected?.kind === "theme" && selected.theme ? selected.theme : null);
    }, [selected?.key, leaving]);
    useLayoutEffect(() => {
        // A partial row under the mouse must not scroll the list away from the pointer.
        if (!leaving && selected?.key !== hovered.current) {
            if (selected) {
                list.current
                    ?.querySelector(".launcher-item.on")
                    ?.scrollIntoView({ block: "nearest" });
            } else {
                dialog.current
                    ?.querySelector(".launcher-empty")
                    ?.scrollIntoView({ block: "start" });
            }
        }

        hovered.current = null;
    }, [selected?.key, index, needle, prefix, leaving, drawing]);
    useEffect(() => {
        const timer = setTimeout(() => {
            setAnnouncement(
                flat.length === 0
                    ? `No results for ${needle}.`
                    : `${flat.length} results${prefix ? ` in ${GROUP_NAMES[prefix].toLowerCase()}` : ""}.`,
            );
        }, 150);

        return () => clearTimeout(timer);
    }, [flat.length, needle, prefix]);

    const changeQuery = (next) => {
        setQuery(next);
        setPick(0);
        list.current?.scrollTo({ top: 0 });
    };

    const chooseType = (next) => {
        changeQuery(next + (prefix ? query.slice(1) : query));

        // Touch can browse the filters without summoning a keyboard over the matches.
        if (document.activeElement !== dialog.current) {
            input.current?.focus({ preventScroll: true });
        }
    };

    const clear = () => {
        changeQuery("");
        input.current?.focus({ preventScroll: true });
    };

    const close = () => store.set({ launcher: false });

    const current = () =>
        !leaving && store.state.launcher && !store.state.auth && input.current?.value === query;

    const run = (item, event) => {
        // Enter can reach the previous selection before a shortcut's close is painted. Calls without
        // an event come only from screenBody's own trusted press, never from a module's arguments.
        if (!item || !current() || (guarded && event && !event.isTrusted)) {
            return;
        }

        if (guarded && ordinary(item) && !available(item, needle)) {
            return;
        }

        if (item.bound) {
            if (item.bound(event)) {
                close();
            }

            return;
        }

        if (item.kind === "session") {
            launchSession(item.session.id);

            return;
        }

        chosen.current = item.kind === "theme";
        close();

        if (item.kind === "theme") {
            preview(null);

            if (item.look) {
                chooseLook(item.look, event);

                return;
            }

            if (item.theme !== prefs().theme) {
                setPrefs({ theme: item.theme });
            }

            return;
        }

        item.run(event);
    };

    const move = (by) => {
        // Start at the best match, then walk in reading order. Only the real options count, even
        // when a view draws other controls. The host, not a data attribute, identifies each row.
        const order = custom
            ? Array.from(list.current.querySelectorAll('[role="option"]'), (node) =>
                  mounted.get(node),
              ).filter(Boolean)
            : flat;
        const from = order.indexOf(selected);

        if (from !== -1) {
            const next = (from + (by % order.length) + order.length) % order.length;

            setPick(positions.get(order[next]));
        }

        input.current?.focus({ preventScroll: true });
    };

    const onKey = (event) => {
        const key = event.key;
        // A touch screen with a keyboard: the launcher holds focus, not its field (see `home` above). Typing goes to the
        // field, which takes focus before the key lands: a letter, a dead key (an accent to come), an input method's
        // keys, or AltGr's (Ctrl+Alt on Windows); not a shortcut. The keys that move and open work from the launcher too.
        const onDialog = event.target === dialog.current;
        const composing = event.isComposing || event.keyCode === 229 || key === "Process";
        const altGr = event.ctrlKey && event.altKey;
        const typing =
            (key.length === 1 || key === "Backspace" || key === "Dead" || composing) &&
            !event.metaKey &&
            (altGr || (!event.ctrlKey && !event.altKey) || composing);

        if (composing) {
            event.stopPropagation();
        }

        if (onDialog && typing) {
            input.current?.focus({ preventScroll: true });

            return;
        }

        if (composing) {
            return;
        }

        if (key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();

            return;
        }

        // With a new result list the host's highlighted item may not even be present. Walk
        // the actual controls; let Enter press only a focused button, never a hidden command.
        if (replacement) {
            const buttons = [...list.current.querySelectorAll("button:not(:disabled)")];
            const at = buttons.indexOf(event.target);
            const field = onDialog || event.target === input.current;
            const down = key === "ArrowDown" || (field && key === "Enter");

            if ((field || at >= 0) && (down || key === "ArrowUp") && buttons.length) {
                event.preventDefault();
                const next = at === -1 ? (down ? 0 : buttons.length - 1) : at + (down ? 1 : -1);

                (buttons[next] ?? input.current).focus();
            }

            return;
        }

        // Toolbar buttons keep their native Enter/Space behavior; options and the input share navigation.
        if (
            !onDialog &&
            event.target !== input.current &&
            !event.target.closest(".launcher-item")
        ) {
            return;
        }

        if (key === "ArrowDown" || (event.ctrlKey && (key === "n" || key === "j"))) {
            event.preventDefault();
            move(1);
        } else if (key === "ArrowUp" || (event.ctrlKey && key === "p")) {
            event.preventDefault();
            move(-1);
        } else if (key === "PageDown") {
            event.preventDefault();
            move(8);
        } else if (key === "PageUp") {
            event.preventDefault();
            move(-8);
        } else if (key === "Enter") {
            event.preventDefault();
            run(selected, event);
        }
    };

    const row = (item) => {
        const remember = (node) => {
            if (node) {
                mounted.set(node, item);
            }
        };

        const mine = positions.get(item);
        const on = mine === index;
        const fullDetail = item.fullDetail;
        const draft = item.kind === "session" ? `${optionId(item)}-draft` : undefined;
        const description = [
            item.label,
            fullDetail,
            item.status,
            item.matchNote,
            item.keys?.replace("Mod", APPLE ? "Command" : "Control"),
        ]
            .filter(Boolean)
            .join(", ");

        const drawn = html`<button
            key=${item.key}
            id=${optionId(item)}
            ref=${custom ? remember : undefined}
            class=${`launcher-item ${on ? "on" : ""} ${item.saysAll ? "says-all" : ""}`}
            data-part="launcher-row"
            role="option"
            tabindex="-1"
            aria-label=${description}
            aria-describedby=${draft}
            aria-selected=${on}
            title=${description}
            onFocus=${() => mine !== index && setPick(mine)}
            onPointerMove=${(event) => {
                if (event.pointerType === "mouse" && mine !== index) {
                    hovered.current = item.key;
                    setPick(mine);
                }
            }}
            onClick=${(event) => run(item, event)}
        >
            ${
                item.kind === "theme"
                    ? html`
                        <span
                            class="swatch"
                            style=${varsStyle(item.vars)}
                            aria-hidden="true"
                        >
                            <i style="background:var(--o-bg)"></i>
                            <i style="background:var(--o-accent)"></i>
                            <i style="background:var(--o-green)"></i>
                            <i style="background:var(--o-red)"></i>
                        </span>
                    `
                    : html`
                        <span class="glyph" aria-hidden="true">
                            ${
                                item.kind === "session"
                                    ? html`<span
                                        class="launcher-folder"
                                        style=${`--folder:${item.folder}`}
                                    ></span>`
                                    : html`
                                        <${Icon}
                                            name=${item.icon}
                                            path=${item.iconPath}
                                            size=${16}
                                        />
                                    `
                            }
                        </span>
                    `
            }
            <span class="main">
                <span class="launcher-title">
                    ${draft && html`<${DraftLabel} session=${item.session} labelId=${draft} />`}
                    <${Marked} text=${item.label} hits=${item.hits} />
                </span>
                ${
                    (item.detail.text || item.matchNote) &&
                    html`<span class="detail">
                        <span
                            class=${`launcher-path ${item.kind === "session" ? "session-path" : ""}`}
                        >
                            <${Marked}
                                text=${item.detail.text}
                                hits=${item.detail.hits}
                            />
                        </span>
                        ${
                            item.matchNote &&
                            html`<span class="launcher-match-note">
                                ${item.matchNote}
                            </span>`
                        }
                    </span>`
                }
            </span>
            ${
                item.status &&
                html`<span class=${`launcher-state ${item.tone}`}>
                    ${item.status}
                </span>`
            }
            ${
                item.kind === "theme" &&
                (item.look ? item.look === prefs().look : item.theme === prefs().theme) &&
                html`<span class="hint">current</span>`
            }
            ${
                item.keys &&
                html`<span class="hint">
                    <${Keys} keys=${item.keys} />
                </span>`
            }
        </button>`;

        return listRow(idOf(item.key), drawn);
    };

    const draw = (group) => html`
        <div role="group" aria-labelledby=${`launcher-group-${group.name ?? group.kind}`}>
            ${
                !(group.kind === "session" && limitedRecent) &&
                html`<div class="launcher-group" data-part="launcher-group">
                    <span id=${`launcher-group-${group.name ?? group.kind}`}>
                        ${
                            group.kind === "session" && recent
                                ? "Recent sessions"
                                : (group.title ?? GROUP_NAMES[group.kind])
                        }
                    </span>
                    <span class="launcher-count">
                        ${group.items.length}${
                            group.total > group.items.length ? ` of ${group.total}` : ""
                        }
                    </span>
                </div>`
            }
            ${group.items.map(row)}
        </div>
    `;

    /** The groups `shown` as a person's own view and layers can have them: no other command is in the contract. */
    const bodyOf = (shown) =>
        screenBody(launcher, () => shown.map(draw), {
            module: "core",
            kind: "panel",
            id: "launcher",
            title: launcher.title,
            close,
            current,
            instance: flat,
            // Each search has other results. Its layers stay.
            opening: "launcher",
            describe: () => {
                const rows = screenRows(
                    "result",
                    flat.filter(ordinary),
                    (item) => ({ id: idOf(item.key), kind: item.kind }),
                    row,
                    (item) => [item.label, item.detail.text],
                );

                return {
                    model: {
                        activeId: selected && ordinary(selected) ? idOf(selected.key) : null,
                        results: rows.list,
                    },
                    replace: () => {
                        // Before the built-in fuzzy matcher or display cap. Only navigation is
                        // delegated, and a press resolves the current destination afresh.
                        const commands = screenRows(
                            "command",
                            actionItems().filter(ordinary),
                            (item) => ({
                                id: idOf(item.key),
                                label: item.label,
                                detail: item.detail ?? "",
                            }),
                        );

                        return {
                            model: { query, commands: commands.list },
                            row: ({ id }) => ({ detail: rows.find(id).detail.text }),
                            actions: {
                                command(id) {
                                    const command = commands.find(id);

                                    if (command) {
                                        run(
                                            actionItems().find(
                                                (item) =>
                                                    ordinary(item) &&
                                                    item.key === command.key &&
                                                    item.label === command.label,
                                            ),
                                        );
                                    }
                                },
                                filter: (token) => {
                                    if (token === "" || Object.hasOwn(PREFIXES, token)) {
                                        chooseType(token);
                                    }
                                },
                            },
                        };
                    },
                    actions: { choose: (id) => run(rows.find(id)), clear },
                    parts: rows.parts,
                    required: rows.required,
                    name: rows.name,
                };
            },
        });

    const results = () => {
        // Layers alone leave every group as it is.
        if (!custom) {
            return bodyOf(groups);
        }

        if (!replacement && !flat.some(ordinary)) {
            return groups.map(draw);
        }

        // A view gets no part, id or action for a reserved command. If the best match is one of
        // those, keep that block first. Otherwise let the view lead with its groups.
        const commands = groups.find((group) => group.kind === "action");
        const fixed = commands?.items.filter((item) => !ordinary(item)) ?? [];
        const other =
            fixed.length > 0 &&
            draw({
                kind: "action",
                name: "other",
                title: "Other actions",
                items: fixed,
            });
        const publicGroups = groups
            .map((group) => {
                if (group !== commands || !fixed.length) {
                    return group;
                }

                const items = group.items.filter(ordinary);

                return { ...group, items, total: items.length };
            })
            .filter((group) => group.items.length);
        const body = bodyOf(publicGroups);

        return !flat.length || ordinary(flat[0]) ? [body, other] : [other, body];
    };

    return html`<div
        class=${`launcher-overlay ${leaving ? "leaving" : ""}`}
        data-part="scrim"
        data-for="launcher"
        data-over=${over ?? undefined}
        inert=${leaving}
        onMouseDown=${scrimPress(close)}
    >
        <section
            class="launcher"
            data-part="launcher"
            data-state=${leaving ? "closing" : undefined}
            ref=${dialog}
            role="dialog"
            aria-modal="true"
            aria-label="Launcher"
            tabindex="-1"
            onKeyDown=${onKey}
            onMouseDown=${(event) =>
                !replacement && event.target !== input.current && event.preventDefault()}
        >
            <div class="grip" aria-hidden="true"></div>
            <div class="launcher-input" data-part="launcher-input">
                <span class="prompt" aria-hidden="true">❯</span>
                <input
                    ref=${input}
                    value=${query}
                    placeholder="Sessions, actions, themes…"
                    aria-label="Search sessions, actions, and themes"
                    autocomplete="off"
                    autocapitalize="none"
                    spellcheck=${false}
                    role="combobox"
                    aria-expanded="true"
                    aria-autocomplete="list"
                    aria-controls="launcher-results"
                    aria-activedescendant=${!replacement && selected ? optionId(selected) : undefined}
                    onInput=${(event) => changeQuery(event.currentTarget.value)}
                />
                ${
                    choices.length > 0 &&
                    html`<button
                        type="button"
                        class="button small"
                        aria-label=${`Reset Launcher view${redirects ? " and command destinations" : ""}`}
                        title=${redirects ? COMMAND_TITLE : undefined}
                        aria-description=${redirects ? COMMAND_TITLE : undefined}
                        onClick=${(event) => {
                            if (event.isTrusted && current()) {
                                chooseViews(
                                    Object.fromEntries(choices.map((slot) => [slot, null])),
                                );

                                if (document.activeElement === event.currentTarget) {
                                    const home = matchMedia("(pointer: coarse)").matches
                                        ? dialog.current
                                        : input.current;

                                    home?.focus({ preventScroll: true });
                                }
                            }
                        }}
                    >
                        ${redirects ? "Reset view and command destinations" : "Reset view"}
                    </button>`
                }
                <kbd class="launcher-escape" aria-hidden="true">esc</kbd>
                <button class="launcher-close" aria-label="Close launcher" onClick=${close}>
                    <${Icon} name="close" size=${18} />
                </button>
            </div>
            <div
                class="launcher-types"
                data-part="launcher-filters"
                role="group"
                aria-label="Search type"
            >
                ${[
                    ["", "All"],
                    ["@", "Sessions"],
                    [">", "Actions"],
                    ["#", "Themes"],
                ].map(
                    ([token, label]) => html`<button
                        aria-pressed=${(prefix ? query[0] : "") === token}
                        onClick=${() => chooseType(token)}
                    >
                        ${label}${token && html`<kbd aria-hidden="true">${token}</kbd>`}
                    </button>`,
                )}
            </div>
            ${
                limitedRecent &&
                html`<div
                    class="launcher-summary"
                    role="group"
                    aria-label="Recent session options"
                >
                    <div class="launcher-group" data-part="launcher-group">
                        <span id="launcher-group-session">Recent sessions</span>
                        <span class="launcher-count">
                            ${recent.items.length} of ${recent.total}
                        </span>
                    </div>
                    <button aria-label="Show all sessions" onClick=${() => chooseType("@")}>
                        Show all <span aria-hidden="true">@</span>
                    </button>
                </div>`
            }
            <div
                class="launcher-list"
                id="launcher-results"
                ref=${list}
                role="listbox"
                aria-label="Search results"
            >
                ${results()}
            </div>
            ${
                !replacement &&
                flat.length === 0 &&
                html`<div class="launcher-empty">
                    <strong>No matches for “${needle}”.</strong>
                    <button class="button" onClick=${clear}>Clear search</button>
                </div>`
            }
            <div
                class="launcher-status"
                role="status"
                aria-live="polite"
                aria-atomic="true"
            >
                ${announcement}
            </div>
            <div class="launcher-foot">
                <span class="launcher-key-help">
                    <kbd>↑</kbd><kbd>↓</kbd> move <kbd>↵</kbd> open <kbd>esc</kbd> close
                </span>
                <span class="launcher-prefix-help">
                    <kbd>></kbd> actions <kbd>@</kbd> sessions <kbd>#</kbd> themes
                </span>
                <span class="launcher-touch-help">
                    > actions · @ sessions · # themes
                </span>
            </div>
        </section>
    </div>`;
}
