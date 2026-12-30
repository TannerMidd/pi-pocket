import { useEffect, useRef, useState } from "preact/hooks";
import {
    actions,
    attempt,
    closeSheet,
    helloRevision,
    notify,
    store,
    worktreeReleasedOf,
} from "../store.js";
import { workersAvailable } from "../delegation.js";
import { html, Sheet, shortPath, Spinner, Switch } from "../ui.js";

const readWorktreeSetting = (server, key) => server?.[key] !== false;
const CLEANUP_DELAY_CHOICES = [
    [0, "At once"],
    [2, "2 hours"],
    [24, "1 day"],
    [168, "1 week"],
];

const readCleanupDelayHours = (server) =>
    typeof server?.worktreeCleanupDelayHours === "number" ? server.worktreeCleanupDelayHours : 2;

/** The choices, with the time that an earlier version set. */
const cleanupDelayChoices = (hours) =>
    CLEANUP_DELAY_CHOICES.some(([value]) => value === hours)
        ? CLEANUP_DELAY_CHOICES
        : [...CLEANUP_DELAY_CHOICES, [hours, hours === 1 ? "1 hour" : `${hours} hours`]].sort(
              ([a], [b]) => a - b,
          );

function OwnerWorktreeSettings({ grouped }) {
    const { server } = store.state;
    const worktreesEnabled = readWorktreeSetting(server, "worktreesEnabled");
    const cleanupOnComplete = readWorktreeSetting(server, "worktreeCleanupOnComplete");
    const cleanupDelayHours = readCleanupDelayHours(server);
    const [saving, setSaving] = useState({
        worktreesEnabled: false,
        worktreeCleanupOnComplete: false,
        worktreeCleanupDelayHours: false,
    });
    const [error, setError] = useState(null);
    const alive = useRef(true);
    const savingRef = useRef({
        worktreesEnabled: false,
        worktreeCleanupOnComplete: false,
        worktreeCleanupDelayHours: false,
    });

    useEffect(() => {
        alive.current = true;

        return () => {
            alive.current = false;
        };
    }, []);

    const save = async (key, next) => {
        if (savingRef.current[key]) {
            return;
        }

        const beforeHello = helloRevision();
        const streamId = store.state.streamId;

        savingRef.current[key] = true;
        setSaving((was) => ({ ...was, [key]: true }));
        setError(null);

        try {
            if (key === "worktreesEnabled") {
                await actions.setWorktreesEnabled(next);
            } else if (key === "worktreeCleanupDelayHours") {
                await actions.setWorktreeCleanupDelayHours(next);
            } else {
                await actions.setWorktreeCleanupOnComplete(next);
            }

            // Keep any accepted server hello authoritative; only fall back if none arrived on this stream during save.
            if (helloRevision() === beforeHello && store.state.streamId === streamId) {
                store.set((state) => ({
                    server: state.server ? { ...state.server, [key]: next } : state.server,
                }));
            }
        } catch (failure) {
            if (alive.current) {
                setError(failure?.message ?? "Could not save the worktree setting.");
            }
        } finally {
            savingRef.current[key] = false;

            if (alive.current) {
                setSaving((was) => ({ ...was, [key]: false }));
            }
        }
    };

    const busy =
        saving.worktreesEnabled ||
        saving.worktreeCleanupOnComplete ||
        saving.worktreeCleanupDelayHours;

    return html`<section class="wt-settings" data-section="worktree-settings">
        ${grouped && html`<h3 class="group-title">Worktree settings</h3>`}
        <div class="sheet-list">
            <div class="setting-row">
                <div class="setting-text">
                    <span>Allow new worktrees</span>
                    <span>Existing worktrees are unaffected.</span>
                </div>
                <${Switch}
                    on=${worktreesEnabled}
                    disabled=${saving.worktreesEnabled}
                    label="Allow new worktrees"
                    onChange=${() => save("worktreesEnabled", !worktreesEnabled)}
                />
            </div>
            ${
                workersAvailable() &&
                html`<div class="setting-row">
                    <div class="setting-text">
                        <span>Clean up finished workers' worktrees</span>
                        <span>
                            After its lead accepts a worker, the rest is automatic: at the time below, the worker is archived and only the chat stays. The worktree folder is deleted with its ignored files, .env files, scratch folder, and copies of projects in it, also with work that was not pushed. Its branch goes too if one of your local branches has all of its commits. Else the branch stays, with uncommitted work on it, until you delete it.
                        </span>
                    </div>
                    <${Switch}
                        on=${cleanupOnComplete}
                        disabled=${saving.worktreeCleanupOnComplete}
                        label="Clean up finished workers' worktrees"
                        onChange=${() => save("worktreeCleanupOnComplete", !cleanupOnComplete)}
                    />
                </div>
                <div class="setting-row" data-setting="worktree-cleanup-delay">
                    <div class="setting-text">
                        <span>Delete them</span>
                        <span>The time after the worker is accepted, or archived by hand. One in use goes when that ends. New work cancels it.</span>
                    </div>
                    <div class="segmented" role="group" aria-label="Delete finished workers' worktrees">
                        ${cleanupDelayChoices(cleanupDelayHours).map(
                            ([value, label]) => html`<button
                                type="button"
                                class=${cleanupDelayHours === value ? "on" : ""}
                                aria-pressed=${cleanupDelayHours === value}
                                disabled=${saving.worktreeCleanupDelayHours}
                                onClick=${() => {
                                    if (cleanupDelayHours !== value) {
                                        void save("worktreeCleanupDelayHours", value);
                                    }
                                }}
                            >
                                ${label}
                            </button>`,
                        )}
                    </div>
                </div>`
            }
        </div>
        ${
            busy &&
            html`<p class="muted small wt-saving" role="status">
                <${Spinner} /> Saving…
            </p>`
        }
        ${
            error &&
            html`<div class="error-box small" role="alert">
                ${error}
            </div>`
        }
    </section>`;
}

export function WorktreeSheet() {
    const { view, server, me, conversationId } = store.state;
    const owner = me?.role === "owner";
    const released = worktreeReleasedOf(conversationId);
    const worktree = released ? undefined : view.conversation?.worktree;
    const [dirty, setDirty] = useState(false);
    const [busy, setBusy] = useState(false);

    const remove = (force) => {
        if (busy || !worktree) {
            return;
        }

        setBusy(true);

        return attempt(async () => {
            try {
                await actions.removeWorktree(force);
                closeSheet();
                notify("info", `Removed the worktree. The branch ${worktree.branch} stays.`);
            } catch (error) {
                // Only uncommitted changes can be overridden; other refusals (Pi at work, a session there) say why.
                if (error.status !== 409 || !/uncommitted changes/.test(error.message ?? "")) {
                    throw error;
                }

                setDirty(true);
            } finally {
                setBusy(false);
            }
        });
    };

    const title = worktree ? "Worktree" : owner ? "Worktrees" : "Worktree";
    const hasSessionInfo = Boolean(worktree || released);

    const current =
        worktree &&
        html`<section class="wt-sheet-section" data-section="current-worktree">
                <p>
                    Branch <span class="mono">${worktree.branch}</span>${
                        owner && worktree.source
                            ? html` from <span class="mono">${shortPath(worktree.source, server?.home)}</span>`
                            : ""
                    }.
                </p>
                <p class="muted small">
                    Deletes the worktree folder and returns to the original folder. The branch and commits stay.
                </p>
                ${
                    dirty
                        ? html`<div class="error-box small">
                              The worktree has uncommitted changes. Removing it anyway loses them, and for a worker also its own folder, with copies of projects whose work may be saved nowhere else.
                          </div>
                          <div class="sheet-actions dialog-bar">
                              <button
                                  type="button"
                                  class="button"
                                  disabled=${busy}
                                  onClick=${closeSheet}
                              >
                                  Cancel
                              </button>
                              <button
                                  type="button"
                                  class="button danger"
                                  disabled=${busy}
                                  onClick=${() => remove(true)}
                              >
                                  ${busy ? "Removing…" : "Remove anyway"}
                              </button>
                          </div>`
                        : html`<div class="dialog-bar">
                              <button
                                  type="button"
                                  class="button wide"
                                  disabled=${busy}
                                  onClick=${() => remove(false)}
                              >
                                  ${busy ? "Removing…" : "Remove the worktree"}
                              </button>
                          </div>`
                }
            </section>`;
    const gone =
        released &&
        html`<section class="wt-sheet-section" data-section="released-worktree">
                <p>This worker is finished, and its worktree folder is deleted. The chat stays.</p>
                ${
                    released.branchWork !== "gone" &&
                    html`<p class="muted small">
                        Its work is on ${released.saved?.length > 0 ? "" : "the branch "}<span class="mono">${released.saved?.length > 0 ? released.saved.join(", ") : released.branch}</span>.
                    </p>`
                }
                <p class="muted small">Start a new session or worker to continue.</p>
            </section>`;

    return html`<${Sheet}
        title=${title}
        onClose=${closeSheet}
        size="form"
        sections=${[
            // Asked before uncommitted changes are lost: never in a view's hands.
            [dirty ? null : "Current", current],
            ["Released", gone],
            [
                "None",
                !hasSessionInfo &&
                    !owner &&
                    html`<p class="muted">This session does not use a worktree.</p>`,
            ],
            ["Settings", owner && html`<${OwnerWorktreeSettings} grouped=${hasSessionInfo} />`],
        ]}
    />`;
}
