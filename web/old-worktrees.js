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
const ROUTE = `x/${MODULE}/old-worktrees`;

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
    // The module's sheet loads for the owner alone, and only while the module is on.
    const ready = moduleSheetReady(MODULE, SHEET);
    const [notice, setNotice] = useState(null);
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

        document.addEventListener("visibilitychange", look);
        void look();

        return () => {
            gone = true;
            document.removeEventListener("visibilitychange", look);
        };
    }, [ready, worktreeCleanupOnComplete, worktreeCleanupDelayHours]);
    useEffect(() => {
        if (!notice) {
            return;
        }

        const timer = setTimeout(() => setNotice(null), Math.max(0, notice.at - Date.now()));

        return () => clearTimeout(timer);
    }, [notice]);

    if (!ready || !notice) {
        return null;
    }

    const close = () =>
        attempt(async () => {
            await api(`${ROUTE}-closed`, {});
            setNotice(null);
        });

    const { goes, stays, at } = notice;

    return html`<div class="trust-bar old-worktrees-bar" role="status">
        <span class="grow">
            ${`${plural(goes, "finished worktree")} will be removed at ${clock(at)}.${
                stays === 0 ? "" : ` ${stays} ${stays === 1 ? "stays" : "stay"}.`
            }`}
            <span class="old-worktrees-what">
                Folders, ignored files, and .env files are deleted for good. Chats and unmerged work stay. To keep the folders, turn this off in the setting.
            </span>
        </span>
        <span class="trust-actions">
            <button
                class="button small"
                onClick=${() => {
                    openModuleSheet(MODULE, SHEET, { scanNow: true });
                    void close();
                }}
            >
                Show list
            </button>
            <button class="button small" onClick=${() => openSheet({ type: "worktree" })}>
                Setting
            </button>
            <button class="icon-button" aria-label="Close" title="Close" onClick=${close}>
                <${Icon} name="close" size=${13} />
            </button>
        </span>
    </div>`;
}
