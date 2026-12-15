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
import { html, Sheet, shortPath, Spinner, Switch } from "../ui.js";

const readWorktreeSetting = (server, key) => server?.[key] !== false;
const CLEANUP_DELAY_CHOICES = [
    [1, "1h"],
    [2, "2h"],
    [4, "4h"],
    [12, "12h"],
    [24, "24h"],
];

const readCleanupDelayHours = (server) => {
    const hours = server?.worktreeCleanupDelayHours;

    return CLEANUP_DELAY_CHOICES.some(([value]) => value === hours) ? hours : 2;
};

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
    const delayLabel = cleanupDelayHours === 1 ? "1 hour" : `${cleanupDelayHours} hours`;

    return html`<section class="wt-settings" data-section="worktree-settings">
        ${grouped && html`<h3 class="group-title">Worktree settings</h3>`}
        <div class="sheet-list">
            <div class="setting-row">
                <div class="setting-text">
                    <span>Allow new worktrees</span>
                    <span>
                        On by default; worktrees remain opt-in per session, fork, or worker. Turning this off blocks new Pocket-managed worktrees server-wide without affecting ordinary sessions or existing checkouts.
                    </span>
                </div>
                <${Switch}
                    on=${worktreesEnabled}
                    disabled=${saving.worktreesEnabled}
                    label="Allow new worktrees"
                    onChange=${() => save("worktreesEnabled", !worktreesEnabled)}
                />
            </div>
            <div class="setting-row">
                <div class="setting-text">
                    <span>Clean up finished workers' worktrees</span>
                    <span>
                        On by default. Releases only newly created owner-owned linked workers' clean worktrees after ${delayLabel} of inactivity once accepted by their lead or archived manually. Workers stay visible unless archived; parent and ordinary sessions, dirty checkouts, and ignored files (including dependencies) are skipped when checked. The branch and conversation stay; start a new session or worker to continue. Separate from Session cleanup's opt-in idle archive sweep.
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
                    <span>Release after inactivity</span>
                    <span>
                        How long a clean accepted or manually archived worker stays inactive before its worktree is released. Follow-up activity cancels the timer.
                    </span>
                </div>
                <div class="segmented" role="group" aria-label="Release after inactivity">
                    ${CLEANUP_DELAY_CHOICES.map(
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
            </div>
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

    return html`<${Sheet} title=${title} onClose=${closeSheet} size="form">
        ${
            worktree &&
            html`<section class="wt-sheet-section" data-section="current-worktree">
                <p>
                    Branch <span class="mono">${worktree.branch}</span> in an isolated checkout${
                        owner && worktree.source
                            ? html` of <span class="mono">${shortPath(worktree.source, server?.home)}</span>`
                            : ""
                    }.
                </p>
                <p class="muted small">
                    Removing the worktree deletes its folder and returns to the original folder; the branch and commits stay.
                </p>
                ${
                    dirty
                        ? html`<div class="error-box small">
                              The worktree has uncommitted changes. Removing it anyway loses them.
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
            </section>`
        }
        ${
            released &&
            html`<section class="wt-sheet-section" data-section="released-worktree">
                <p>
                    This worker's worktree was released after completion. Branch <span class="mono">${released.branch}</span> and this conversation stay in history.
                </p>
                <p class="muted small">
                    To continue working on this branch, start a new session or worker. Released workers do not resume in a shared folder.
                </p>
            </section>`
        }
        ${
            !hasSessionInfo &&
            !owner &&
            html`<p class="muted">This session works in its folder, not in a worktree.</p>`
        }
        ${owner && html`<${OwnerWorktreeSettings} grouped=${hasSessionInfo} />`}
    <//>`;
}
