// The branch picker: the git branch this session's folder has checked out, and the others to switch to or make, in a
// menu down from the branch in the top bar.
import { useEffect, useRef, useState } from "preact/hooks";
import {
    actions,
    attempt,
    canCreateOrTrackBranch,
    canSteer,
    canSwitchLocalBranch,
    clearWorkspaceReadCaches,
    closeSheet,
    isRemoteWorkspace,
    notify,
    remoteWorkspaceGeneration,
    scoped,
    store,
} from "../store.js";
import { useDragToClose } from "../gestures.js";
import {
    anchorStyle,
    BOTTOM_SHEETS,
    html,
    Icon,
    popAnchor,
    scrimPress,
    shortPath,
    Spinner,
    timeAgo,
} from "../ui.js";

const coarsePointer = matchMedia("(pointer: coarse)").matches;

/**
 * The picker is for people who can steer in a local git repository, or an eligible owner in a
 * remote git repository (`workspaceRead.branches`).
 */
export const branchAvailable = () => {
    const state = store.state;

    if (!state.view.branch) {
        return false;
    }

    if (isRemoteWorkspace(state)) {
        return Boolean(state.view.workspaceRead?.branches);
    }

    return canSteer();
};

/** Where the picker opens: under the branch in the top bar (`popAnchor`), or above the message box without it. */
const branchAnchor = () => popAnchor(".topbar button.title-branch") ?? popAnchor(".composer");

/** What a folder has checked out, in a few characters: its branch, or the commit it is at. */
export const headLabel = (head) => head?.branch ?? head?.detached ?? "";

/** A name typed for a new branch, as git takes one: spaces become dashes. */
const asBranchName = (text) => text.trim().replace(/\s+/g, "-");

function isUnknownOutcomeError(error) {
    const status = error?.status;

    return status === undefined || status === 0 || status >= 502;
}

/** Why this person cannot switch branches here now, or null when they can: the server's rules, said before a tap. */
function whyNot() {
    const { view, me } = store.state;

    if (isRemoteWorkspace() && !canSwitchLocalBranch()) {
        return "Read-only in remote workspaces: switching or creating branches is not available yet.";
    }

    if (!canSteer()) {
        return "Viewers can see the branch, not switch it.";
    }

    if (scoped()) {
        return "You were invited to one session: switching the branch changes the whole folder.";
    }

    if (view.turns?.on && view.turns.driver !== me?.id) {
        return "Take turns is on: the driver switches branches.";
    }

    if (view.live?.busy) {
        return "Pi is working: switch once it is done, or stop it.";
    }

    return null;
}

/** How far a branch is from the remote branch it follows, as ↑2 ↓1, or that the remote branch is gone. */
function Track({ upstream }) {
    if (!upstream) {
        return null;
    }

    if (upstream.gone) {
        return html`<span class="branch-track warn" title=${`${upstream.name} is gone`}>gone</span>`;
    }

    return (
        (upstream.ahead > 0 || upstream.behind > 0) &&
        html`<span class="branch-track" title=${`Against ${upstream.name}`}>
            ${upstream.ahead > 0 ? `↑${upstream.ahead}` : ""}${upstream.ahead > 0 && upstream.behind > 0 ? " " : ""}${upstream.behind > 0 ? `↓${upstream.behind}` : ""}
        </span>`
    );
}

/**
 * The branch picker: a menu down from the branch, with the folder's branches (the current one first and checked, then
 * the newest), the remote branches it has no local branch for, and, for a name typed that is not a branch yet, a new
 * branch made from what is checked out. Arrows and Enter pick, as in the model picker; `/branch fix` opens it already
 * searching.
 */
export function BranchPicker() {
    const { view, server } = store.state;
    const [query, setQuery] = useState(store.state.sheet?.query ?? "");
    const [branches, setBranches] = useState(null);
    const [error, setError] = useState(null);
    const [switching, setSwitching] = useState(false);
    const [remoteConfirm, setRemoteConfirm] = useState(null);
    const [remoteUnknownError, setRemoteUnknownError] = useState(null);
    const [refreshNonce, setRefreshNonce] = useState(0);
    const [picked, setPicked] = useState(0);
    const [anchor, setAnchor] = useState(branchAnchor);
    const box = useRef(null);
    const search = useRef(null);
    const list = useRef(null);
    const confirmToken = useRef(0);
    // Arrows scroll the list to the row they reach; the mouse does not, or the list would run away under it.
    const keyed = useRef(false);

    // On a phone, a swipe away from where it opens closes it: up, under the top bar's branch.
    useDragToClose(box, {
        dir: anchor?.down ? "up" : "down",
        onClose: closeSheet,
        enabled: BOTTOM_SHEETS.matches,
    });
    const remoteWorkspace = isRemoteWorkspace();
    const canSwitch = canSwitchLocalBranch();
    const canCreate = canCreateOrTrackBranch();
    const readOnly = remoteWorkspace && !canSwitch;
    const generation = remoteWorkspaceGeneration();
    const blocked = whyNot();
    const needle = query.trim().toLowerCase();
    const matches = (name) => needle === "" || name.toLowerCase().includes(needle);
    // The current branch first, then the rest newest first: Enter on an untouched list keeps the branch.
    const local = (branches?.local ?? [])
        .filter((branch) => matches(branch.name))
        .sort((a, b) => Number(b.current) - Number(a.current));
    const remote = (branches?.remote ?? []).filter((branch) => matches(branch.name));
    const name = asBranchName(query);
    // A name typed that is no branch yet, here or as a remote one (which its own row switches to), can be made (local only).
    const make =
        canCreate &&
        branches &&
        name !== "" &&
        !branches.local.some((branch) => branch.name === name) &&
        !branches.remote.some((branch) => branch.name.slice(branch.name.indexOf("/") + 1) === name)
            ? name
            : null;
    const rows = [
        ...local.map((branch) => ({ kind: "local", key: `l:${branch.name}`, branch })),
        ...remote.map((branch) => ({ kind: "remote", key: `r:${branch.name}`, branch })),
        ...(make ? [{ kind: "make", key: "make", name: make }] : []),
    ];
    // The list can change while the picker is open.
    const active = Math.max(0, Math.min(picked, rows.length - 1));

    useEffect(() => {
        const place = () => setAnchor(branchAnchor());
        const onKey = (event) => event.key === "Escape" && closeSheet();

        addEventListener("resize", place);
        visualViewport?.addEventListener("resize", place);
        addEventListener("keydown", onKey);
        // Keys go to the picker, not the message box behind it. Phones keep their keyboard down until the search is tapped.
        (coarsePointer ? box.current : search.current)?.focus({ preventScroll: true });

        return () => {
            removeEventListener("resize", place);
            visualViewport?.removeEventListener("resize", place);
            removeEventListener("keydown", onKey);
        };
    }, []);
    // Read each time the picker opens (one opened again while it was closing, or by `/branch name` while open, is the same
    // picker) and when the branch or room changes while it is open.
    const opened = store.state.sheet;
    const conversationId = store.state.conversationId;
    const cwd = view.agent?.cwd ?? view.conversation?.cwd ?? "";
    const canBranches = branchAvailable();
    const head = JSON.stringify(view.branch);

    useEffect(() => {
        if (opened?.type !== "branch") {
            return;
        }

        if (!canBranches) {
            setBranches(null);
            closeSheet();

            return;
        }

        let live = true;

        setBranches(null);
        setError(null);
        setRemoteConfirm(null);
        confirmToken.current += 1;
        actions.branches().then(
            (each) => {
                if (
                    live &&
                    store.state.conversationId === conversationId &&
                    remoteWorkspaceGeneration() === generation &&
                    branchAvailable()
                ) {
                    setBranches(each);
                }
            },
            (failure) => {
                if (live && store.state.conversationId === conversationId) {
                    setError(failure.message);
                }
            },
        );

        return () => {
            live = false;
        };
    }, [opened, head, conversationId, cwd, generation, canBranches, refreshNonce]);
    useEffect(() => {
        confirmToken.current += 1;
        setRemoteConfirm(null);
    }, [conversationId, cwd, generation, head, blocked, canSwitch]);
    useEffect(() => {
        if (opened?.type === "branch" && opened.query !== undefined) {
            setQuery(opened.query);
            setPicked(0);
        }
    }, [opened]);
    useEffect(() => {
        if (!keyed.current) {
            return;
        }

        keyed.current = false;
        list.current?.querySelector(".pop-menu-row.on")?.scrollIntoView({ block: "nearest" });
    }, [active]);

    const startRemoteBranchPreflight = (branchName) => {
        const token = ++confirmToken.current;

        setError(null);
        setRemoteUnknownError(null);
        setRemoteConfirm({ loading: true, name: branchName });
        actions.switchBranchPreflight(branchName).then(
            (preflight) => {
                if (
                    confirmToken.current !== token ||
                    store.state.conversationId !== conversationId ||
                    remoteWorkspaceGeneration() !== generation ||
                    (store.state.view.agent?.cwd ?? store.state.view.conversation?.cwd ?? "") !==
                        cwd
                ) {
                    return;
                }

                setRemoteConfirm({ loading: false, name: branchName, preflight });
            },
            (failure) => {
                if (confirmToken.current !== token) {
                    return;
                }

                setRemoteConfirm({
                    loading: false,
                    name: branchName,
                    preflight: {
                        supported: false,
                        reason: failure?.message || "Could not verify remote branch state.",
                    },
                });
            },
        );
    };

    const dispatchRemoteSwitch = async () => {
        const preflight = remoteConfirm?.preflight;

        if (!preflight?.supported || !preflight.pin || switching) {
            return;
        }

        const currentBlocked = whyNot();

        if (currentBlocked) {
            setRemoteConfirm(null);
            notify("error", currentBlocked);

            return;
        }

        setSwitching(true);
        setError(null);
        setRemoteUnknownError(null);

        try {
            const { branch } = await actions.switchBranch({
                name: preflight.pin.branch,
                confirm: preflight.pin,
            });

            if (store.state.conversationId !== conversationId) {
                return;
            }

            setRemoteConfirm(null);
            clearWorkspaceReadCaches(conversationId);
            notify("info", `On ${branch} now.`);
            closeSheet();
        } catch (failure) {
            if (store.state.conversationId !== conversationId) {
                return;
            }

            setRemoteConfirm(null);

            if (isUnknownOutcomeError(failure)) {
                const message =
                    "Connection dropped after sending the branch switch request. Refresh the branch list to verify which branch is checked out on the remote before trying again.";

                setRemoteUnknownError(message);
                notify("error", message);
            } else {
                const message = failure?.message || "Could not switch branches.";

                setError(message);
                notify("error", message);
                setRefreshNonce((n) => n + 1);
            }
        } finally {
            setSwitching(false);
        }
    };

    const pick = (row) => {
        if (row.kind === "local" && row.branch.current) {
            closeSheet();

            return;
        }

        if (readOnly) {
            return;
        }

        if (remoteWorkspace && row.kind !== "local") {
            return;
        }

        if (row.kind === "local" && row.branch.worktree) {
            notify(
                "info",
                `${row.branch.name} is checked out in ${shortPath(row.branch.worktree, server?.home)}: git switches to it only there.`,
            );

            return;
        }

        if (blocked) {
            notify("error", blocked);

            return;
        }

        if (remoteWorkspace) {
            startRemoteBranchPreflight(row.branch.name);

            return;
        }

        const target =
            row.kind === "remote"
                ? { track: row.branch.name }
                : row.kind === "make"
                  ? { name: row.name, create: true }
                  : { name: row.branch.name };

        setSwitching(true);
        attempt(async () => {
            const { branch } = await actions.switchBranch(target);

            notify("info", `On ${branch} now.`);
            closeSheet();
        }).then(() => setSwitching(false));
    };

    const rowBody = (each) => {
        if (each.kind === "make") {
            return html`<${Icon} name="plus" size=${14} />
                <span class="pop-menu-row-text">
                    <span class="pop-menu-row-name">Make the branch <span class="mono">${each.name}</span></span>
                    <span class="pop-menu-row-sub">from ${headLabel(view.branch) || "here"}${branches.changed > 0 ? ", with your uncommitted changes" : ""}</span>
                </span>`;
        }

        const { branch } = each;
        const sub =
            each.kind === "local" && branch.worktree
                ? `in another worktree: ${shortPath(branch.worktree, server?.home)}`
                : [branch.subject, branch.at ? timeAgo(branch.at) : "no commits yet"]
                      .filter(Boolean)
                      .join(" · ");

        return html`<span class="pop-menu-row-text">
                <span class="pop-menu-row-name mono">${branch.name}</span>
                <span class="pop-menu-row-sub">${sub}</span>
            </span>
            ${each.kind === "local" && html`<${Track} upstream=${branch.upstream} />`}
            ${each.kind === "local" && branch.current && html`<${Icon} name="check" size=${14} />`}`;
    };

    // Arrows and Enter move through the rows from the search box or the picker itself, not from its other buttons.
    const onKeyDown = (event) => {
        if (
            event.isComposing ||
            rows.length === 0 ||
            (event.target !== search.current && event.target !== box.current)
        ) {
            return;
        }

        // Alt+↑/↓ stays the app's: it switches sessions.
        const step = event.altKey
            ? 0
            : event.key === "ArrowDown"
              ? 1
              : event.key === "ArrowUp"
                ? -1
                : 0;

        if (step !== 0) {
            event.preventDefault();
            keyed.current = true;
            setPicked((active + step + rows.length) % rows.length);
        } else if (event.key === "Enter" && rows[active] && !switching) {
            event.preventDefault();
            pick(rows[active]);
        }
    };

    const row = (each, index, body) => {
        const isCurrent = each.kind === "local" && each.branch.current;
        const remoteDisallowed = remoteWorkspace && each.kind !== "local";
        const rowDisabled = switching || remoteDisallowed || (Boolean(blocked) && !isCurrent);

        return html`<button
            key=${each.key}
            class=${`pop-menu-row ${index === active ? "on" : ""} ${each.branch?.worktree ? "elsewhere" : ""} ${remoteDisallowed || (Boolean(blocked) && !isCurrent) ? "blocked" : ""}`}
            role="option"
            aria-selected=${isCurrent}
            disabled=${rowDisabled}
            onMouseMove=${() => index !== active && setPicked(index)}
            onClick=${() => pick(each)}
        >
            ${body}
        </button>`;
    };

    const preflight = remoteConfirm?.preflight;

    return html`<div
        class="overlay pop-overlay"
        onMouseDown=${scrimPress(closeSheet)}
    >
        <section
            class=${`pop-menu branch-picker ${anchor ? (anchor.down ? "down" : "") : "free"}`}
            style=${anchorStyle(anchor)}
            ref=${box}
            role="dialog"
            aria-modal="true"
            aria-label="Branch"
            tabindex="-1"
            onKeyDown=${onKeyDown}
        >
            <div class="grip" aria-hidden="true"></div>
            <header class="pop-menu-head">
                <span>
                    Branch
                    ${
                        switching &&
                        html` <span class="branch-switching muted small" role="status">
                            <${Spinner} /> Switching…
                        </span>`
                    }
                </span>
                <span class="branch-head mono" title=${view.branch?.detached ? "No branch: a commit" : "Checked out"}>
                    <${Icon} name="fork" size=${12} /> ${headLabel(view.branch) || "none"}
                </span>
            </header>
            <label class="search pop-menu-search">
                <${Icon} name="search" size=${15} />
                <input
                    ref=${search}
                    placeholder=${
                        canCreate
                            ? "Switch to or make a branch"
                            : canSwitch
                              ? "Switch to a local branch"
                              : "Filter branches"
                    }
                    value=${query}
                    disabled=${switching}
                    autocapitalize="off"
                    autocomplete="off"
                    spellcheck="false"
                    onInput=${(event) => {
                        setQuery(event.currentTarget.value);
                        setPicked(0);
                    }}
                />
            </label>
            ${
                blocked &&
                html`<div class="branch-blocked warn small" role="status">${blocked}</div>`
            }
            ${
                remoteUnknownError &&
                html`<div class="remote-confirm remote-confirm-notice" role="status">
                    <p class="err small">${remoteUnknownError}</p>
                    <div class="remote-confirm-actions">
                        <button
                            type="button"
                            class="chip"
                            onClick=${() => {
                                setRemoteUnknownError(null);
                                clearWorkspaceReadCaches(conversationId);
                                setRefreshNonce((n) => n + 1);
                            }}
                        >
                            Refresh branches
                        </button>
                    </div>
                </div>`
            }
            ${
                remoteWorkspace &&
                remoteConfirm &&
                html`<div class="remote-confirm" role="region" aria-label="Confirm remote branch switch">
                    ${
                        remoteConfirm.loading
                            ? html`<p class="muted small">Checking remote branch state…</p>`
                            : !preflight?.supported
                              ? html`<p class="warn small">${preflight?.reason || "Cannot switch to this branch remotely."}</p>
                                    <div class="remote-confirm-actions">
                                        <button
                                            type="button"
                                            class="chip"
                                            onClick=${() => {
                                                confirmToken.current += 1;
                                                setRemoteConfirm(null);
                                            }}
                                        >
                                            Dismiss
                                        </button>
                                    </div>`
                              : html`<p class="small">
                                        Switch to existing local branch <span class="mono">${preflight.name}</span>
                                        ${
                                            preflight.targetCommit &&
                                            html` (<span class="mono">${preflight.targetCommit.slice(0, 7)}</span>)`
                                        }?
                                    </p>
                                    ${
                                        preflight.targetSubject &&
                                        html`<p class="muted small">${preflight.targetSubject}</p>`
                                    }
                                    ${
                                        preflight.changedCount > 0 &&
                                        html`<p class="warn small">
                                            ${preflight.changedCount} uncommitted ${preflight.changedCount === 1 ? "file" : "files"} will be carried over; Git refuses if any would be overwritten.
                                        </p>`
                                    }
                                    <div class="remote-confirm-actions">
                                        <button
                                            type="button"
                                            class="chip danger"
                                            disabled=${switching}
                                            onClick=${dispatchRemoteSwitch}
                                        >
                                            ${switching ? "Switching…" : "Confirm switch"}
                                        </button>
                                        <button
                                            type="button"
                                            class="chip"
                                            disabled=${switching}
                                            onClick=${() => {
                                                confirmToken.current += 1;
                                                setRemoteConfirm(null);
                                            }}
                                        >
                                            Cancel
                                        </button>
                                    </div>`
                    }
                </div>`
            }
            <div
                class=${`pop-menu-list ${blocked ? "blocked" : ""}`}
                ref=${list}
                role="listbox"
                aria-label="Branches"
            >
                ${error && html`<p class="muted pop-menu-note">${error}</p>`}
                ${!branches && !error && html`<p class="muted pop-menu-note">Asking git…</p>`}
                ${
                    branches &&
                    rows.length === 0 &&
                    html`<p class="muted pop-menu-note">No branch matches “${query.trim()}”.</p>`
                }
                ${rows.flatMap((each, index) => [
                    each.kind === "remote" &&
                        rows[index - 1]?.kind !== "remote" &&
                        html`<div class="pop-menu-label" key="remote">
                            ${remoteWorkspace ? "Remote (read-only)" : "Remote"}
                        </div>`,
                    row(each, index, rowBody(each)),
                ])}
            </div>
            ${
                branches &&
                ((!blocked && branches.changed > 0) ||
                    branches.more > 0 ||
                    (remoteWorkspace && canSwitch)) &&
                html`<div class="pop-menu-foot small">
                    ${
                        remoteWorkspace &&
                        canSwitch &&
                        html`<p class="muted">
                            Only switching to an existing local branch is available in remote workspaces.
                        </p>`
                    }
                    ${
                        !blocked &&
                        branches.changed > 0 &&
                        html`<p class="muted">
                            ${branches.changed} uncommitted ${branches.changed === 1 ? "file" : "files"} (carried over unless conflicting).
                        </p>`
                    }
                    ${
                        branches.more > 0 &&
                        html`<p class="muted">
                            ${`${branches.more.toLocaleString()} older branches are not listed.`}
                        </p>`
                    }
                </div>`
            }
        </section>
    </div>`;
}
