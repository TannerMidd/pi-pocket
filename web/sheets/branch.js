// The branch picker: the git branch this session's folder has checked out, and the others to switch to or make, in a
// menu down from the branch in the top bar.
import { useContext, useEffect, useRef, useState } from "preact/hooks";
import {
    listRow,
    moveInBody,
    replaces,
    screenRows,
    sheetBody,
    useOpenSheet,
    useScreenIds,
} from "../screen-view.js";
import {
    actions,
    attempt,
    canSteer,
    closeSheet,
    notify,
    scoped,
    store,
    worktreeReleasedOf,
} from "../store.js";
import {
    anchorStyle,
    html,
    Icon,
    popAnchor,
    ResetView,
    scrimPress,
    SheetInfo,
    shortPath,
    Spinner,
    timeAgo,
    usePicker,
} from "../ui.js";

/** The picker is for people who can steer, in a session whose folder is in a git repository. */
export const branchAvailable = () =>
    canSteer() &&
    Boolean(store.state.view.branch) &&
    !worktreeReleasedOf(store.state.conversationId);

const branchAnchor = () =>
    (store.state.sheet?.from ? popAnchor(store.state.sheet.from) : null) ?? popAnchor(".composer");

/** What a folder has checked out, in a few characters: its branch, or the commit it is at. */
export const headLabel = (head) => head?.branch ?? head?.detached ?? "";

/** A name typed for a new branch, as git takes one: spaces become dashes. */
const asBranchName = (text) => text.trim().replace(/\s+/g, "-");

/** Why this person cannot switch branches here now, or null when they can: the server's rules, said before a tap. */
function whyNot() {
    const { view, me } = store.state;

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
    const info = useContext(SheetInfo);
    const { view, server } = store.state;
    const shown = useOpenSheet("branch");
    const idOf = useScreenIds();
    const [query, setQuery] = useState(store.state.sheet?.query ?? "");
    const [branches, setBranches] = useState(null);
    const [error, setError] = useState(null);
    const [switching, setSwitching] = useState(false);
    const [picked, setPicked] = useState(0);
    const box = useRef(null);
    const search = useRef(null);
    const list = useRef(null);
    // Arrows scroll the list to the row they reach; the mouse does not, or the list would run away under it.
    const keyed = useRef(false);

    const anchor = usePicker(box, search, list, branchAnchor);
    const blocked = whyNot();
    const needle = query.trim().toLowerCase();
    const matches = (name) => needle === "" || name.toLowerCase().includes(needle);
    // The current branch first, then the rest newest first: Enter on an untouched list keeps the branch.
    const local = (branches?.local ?? [])
        .filter((branch) => matches(branch.name))
        .sort((a, b) => Number(b.current) - Number(a.current));
    const remote = (branches?.remote ?? []).filter((branch) => matches(branch.name));
    const name = asBranchName(query);
    // A name typed that is no branch yet, here or as a remote one (which its own row switches to), can be made.
    const make =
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

    // Read each time the picker opens and when the branch changes while it is open.
    const opened = store.state.sheet;
    const head = JSON.stringify(view.branch);

    useEffect(() => {
        if (opened?.type !== "branch") {
            return;
        }

        let live = true;

        setError(null);
        actions.branches().then(
            (each) => live && setBranches(each),
            (failure) => live && setError(failure.message),
        );

        return () => {
            live = false;
        };
    }, [opened, head]);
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

    const pick = (row) => {
        if (row.kind === "local" && row.branch.current) {
            closeSheet();

            return;
        }

        if (row.kind === "local" && row.branch.worktree) {
            notify(
                "info",
                `${row.branch.name} is checked out in ${shortPath(row.branch.worktree, server?.home)}: git switches to it only there.`,
            );

            return;
        }

        const refused = whyNot();

        if (refused) {
            notify("error", refused);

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

            if (store.state.sheet === opened) {
                closeSheet();
            }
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
    const replacement = replaces("branch");

    const onKeyDown = (event) => {
        if (replacement) {
            moveInBody(event, list.current, search.current);

            return;
        }

        if (
            event.isComposing ||
            event.keyCode === 229 ||
            rows.length === 0 ||
            (event.target !== search.current && event.target !== list.current)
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

    // A new branch is another row for each name typed.
    const idOfRow = ({ kind, key }) => idOf(kind === "make" ? `${key}:${name}` : key);

    const row = (each, index, body) => {
        const isCurrent = each.kind === "local" && each.branch.current;
        const rowDisabled = switching || (Boolean(blocked) && !isCurrent);

        return listRow(
            idOfRow(each),
            html`<button
                key=${each.key}
                class=${`pop-menu-row ${index === active ? "on" : ""} ${each.branch?.worktree ? "elsewhere" : ""} ${Boolean(blocked) && !isCurrent ? "blocked" : ""}`}
                role="option"
                id=${`branch-option-${index}`}
                aria-selected=${isCurrent}
                disabled=${rowDisabled}
                onMouseMove=${() => index !== active && setPicked(index)}
                onClick=${() => pick(each)}
            >
                ${body}
            </button>`,
        );
    };

    // A person's own view gets no name, path or commit: only what kind of row each is. The press goes through the row's
    // own choice, which checks again who may switch, and when.
    const describe = () => {
        const {
            list,
            parts,
            required,
            find,
            name: says,
        } = screenRows(
            "branch",
            rows,
            (each) => ({
                id: idOfRow(each),
                kind: each.kind === "make" ? "new" : each.kind,
                current: Boolean(each.branch?.current),
                elsewhere: Boolean(each.branch?.worktree),
            }),
            (each, index) => row(each, index, rowBody(each)),
            (each) => [each.branch?.name ?? each.name],
        );

        return {
            model: {
                branches: list,
                activeId: list[active]?.id ?? null,
                canSwitch: !blocked && !switching,
            },
            actions: {
                choose: (id) => {
                    const each = find(id);

                    if (each && !switching) {
                        pick(each);
                    }
                },
            },
            parts,
            required,
            name: says,
        };
    };

    const original = rows.flatMap((each, index) => [
        each.kind === "remote" &&
            rows[index - 1]?.kind !== "remote" &&
            html`<div class="pop-menu-label" key="remote">Remote</div>`,
        row(each, index, rowBody(each)),
    ]);

    return html`<div
        class="overlay pop-overlay"
        onMouseDown=${scrimPress(closeSheet)}
    >
        <section
            class=${`pop-menu branch-picker ${anchor ? (anchor.down ? "down" : "") : "free"}`}
            data-state=${info?.closing ? "closing" : undefined}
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
                    placeholder="Switch to or make a branch"
                    aria-label="Switch to or make a branch"
                    role="combobox"
                    aria-expanded="true"
                    aria-autocomplete="list"
                    aria-controls="branch-options"
                    aria-activedescendant=${!replacement && rows.length ? `branch-option-${active}` : undefined}
                    value=${query}
                    readonly=${switching}
                    autocapitalize="off"
                    autocomplete="off"
                    spellcheck="false"
                    onInput=${(event) => {
                        setQuery(event.currentTarget.value);
                        setPicked(0);
                        list.current?.scrollTo({ top: 0 });
                    }}
                />
            </label>
            ${
                blocked &&
                html`<div class="branch-blocked warn small" role="status">${blocked}</div>`
            }
            <div
                class=${`pop-menu-list ${blocked ? "blocked" : ""}`}
                ref=${list}
                id="branch-options"
                role="listbox"
                aria-label="Branches"
                tabindex="-1"
                aria-activedescendant=${!replacement && rows.length ? `branch-option-${active}` : undefined}
                aria-busy=${switching || (!branches && !error)}
            >
                ${error && html`<p class="muted pop-menu-note">${error}</p>`}
                ${
                    !branches &&
                    !error &&
                    html`<p class="muted pop-menu-note" role="status">
                        <${Spinner} hidden /> Asking git…
                    </p>`
                }
                ${
                    branches &&
                    rows.length === 0 &&
                    html`<p class="muted pop-menu-note">No branch matches “${query.trim()}”.</p>`
                }
                ${sheetBody(shown, "Branch", closeSheet, original, describe)}
            </div>
            <${ResetView} type="branch" />
            ${
                branches &&
                ((!blocked && branches.changed > 0) || branches.more > 0) &&
                html`<div class="pop-menu-foot small">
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
