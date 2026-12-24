// The first start of 0.37.0 releases the old worktrees that a lead accepted or archived before. This bar tells the owner
// what goes and when, until they open the list, close the bar, or the time ends. The server keeps whether it was closed.
import { useEffect, useState } from "preact/hooks";
import { api } from "./api-client.js";
import { moduleSheetReady, openModuleSheet } from "./extension-ui.js";
import { attempt } from "./notices.js";
import { openSheet, store } from "./store.js";
import { plural } from "./turns.js";
import { html, Icon } from "./ui.js";

const MODULE = "session-cleanup";
const SHEET = "cleanup";
const ROUTE = "old-worktrees";
const LOOK_MS = 10 * 60 * 1000;

/** When it is, in the time of this device: with the day, when that is not today. */
function clock(at) {
    const date = new Date(at);

    return date.toLocaleString([], {
        ...(date.toDateString() === new Date().toDateString() ? {} : { weekday: "long" }),
        hour: "2-digit",
        minute: "2-digit",
    });
}

export function OldWorktreesBar() {
    // The clean-up runs with the module off too: then only its list is missing.
    const ready = store.state.me?.role === "owner";
    const [notice, setNotice] = useState(null);
    const [turn, setTurn] = useState(0);
    const { worktreeCleanupOnComplete, worktreeCleanupDelayHours } = store.state.server ?? {};

    useEffect(() => {
        if (!ready) {
            setNotice(null);

            return;
        }

        let gone = false;

        // Another device may have closed it meanwhile.
        const look = async () => {
            if (document.hidden) {
                return;
            }

            const answer = await api(ROUTE).catch(() => undefined);

            if (!gone && answer !== undefined) {
                setNotice(answer.notice ?? null);
            }
        };

        // One that something held at the update comes later.
        const timer = setInterval(look, LOOK_MS);

        document.addEventListener("visibilitychange", look);
        void look();

        return () => {
            gone = true;
            clearInterval(timer);
            document.removeEventListener("visibilitychange", look);
        };
    }, [ready, turn, worktreeCleanupOnComplete, worktreeCleanupDelayHours]);
    useEffect(() => {
        if (!notice) {
            return;
        }

        // The others may still wait.
        const timer = setTimeout(
            () => setTurn((turn) => turn + 1),
            Math.max(0, notice.at - Date.now()) + 1000,
        );

        return () => clearTimeout(timer);
    }, [notice]);

    if (!ready || !notice) {
        return null;
    }

    const close = () =>
        attempt(async () => {
            await api(`${ROUTE}/closed`, {});
            setNotice(null);
        });

    const { goes, stays, branches, at } = notice;

    return html`<div class="trust-bar old-worktrees-bar" role="status">
        <span class="grow">
            ${`${[
                ...(goes === 0 ? [] : [plural(goes, "finished worktree")]),
                ...(branches === 0
                    ? []
                    : [`the merged branches of ${plural(branches, "old worker")}`]),
            ].join(" and ")} will be removed at ${clock(at)}.${
                stays === 0 ? "" : ` ${stays} ${stays === 1 ? "stays" : "stay"}.`
            }`}
            <span class="old-worktrees-what">
                Folders, ignored files, and .env files are deleted for good. Chats, and branches with unmerged work, stay. To keep the folders, turn this off in the setting.
            </span>
        </span>
        <span class="trust-actions">
            ${
                moduleSheetReady(MODULE, SHEET) &&
                html`<button
                    class="button small"
                    onClick=${() => {
                        openModuleSheet(MODULE, SHEET, { scanNow: true });
                        void close();
                    }}
                >
                    Show list
                </button>`
            }
            <button class="button small" onClick=${() => openSheet({ type: "worktree" })}>
                Setting
            </button>
            <button class="icon-button" aria-label="Close" title="Close" onClick=${close}>
                <${Icon} name="close" size=${13} />
            </button>
        </span>
    </div>`;
}
