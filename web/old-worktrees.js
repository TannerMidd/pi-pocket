// Workers that were finished before the update to 0.37.0 keep their folders until the owner taps OK here: closing the bar
// is no OK, and the next start of the server asks again. After the OK the bar says what goes and when, until they open the
// list, close the bar, or the time ends. The server keeps whether it was closed.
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

const after = (hours) =>
    hours === 0
        ? "at once"
        : `after ${hours === 168 ? "1 week" : hours === 24 ? "1 day" : plural(hours, "hour")}`;

const what = (folders, branches) =>
    [
        folders > 0 && plural(folders, "finished worktree"),
        branches > 0 && `the merged branches of ${plural(branches, "old worker")}`,
    ]
        .filter(Boolean)
        .join(" and ");

export function OldWorktreesBar() {
    // The clean-up runs with the module off too: then only its list is missing.
    const ready = store.state.me?.role === "owner";
    const [notice, setNotice] = useState(null);
    const [turn, setTurn] = useState(0);
    const [starting, setStarting] = useState(false);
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
        if (!notice?.at) {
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

    const start = async () => {
        setStarting(true);
        await attempt(async () => setNotice((await api(`${ROUTE}/ok`, {})).notice ?? null));
        setStarting(false);
    };

    const { asks, goes, stays, branches, at } = notice;
    const asked = asks.folders + asks.branches > 0;
    const timed = goes + branches > 0;
    const one = asks.folders === 1 && asks.branches === 0;
    const lines = [
        asked &&
            `${what(asks.folders, asks.branches)} from before the update ${one ? "stays" : "stay"} until you tap OK. Then ${one ? "it is" : "they are"} deleted ${after(worktreeCleanupDelayHours ?? 2)}.`,
        timed &&
            `${what(goes, branches)} will be removed at ${clock(at)}.${
                stays === 0 ? "" : ` ${stays} ${stays === 1 ? "stays" : "stay"}.`
            }`,
    ];
    const details = [
        asks.folders + goes > 0 &&
            "Folders are deleted for good, with ignored files, .env files, and copies of projects in them, also with work that was not pushed.",
        "Chats, and branches with unmerged work, stay.",
        timed && "To keep the folders, turn this off in the setting.",
    ];

    return html`<div class="trust-bar old-worktrees-bar" role="status">
        <span class="grow">
            ${lines.filter(Boolean).join(" ")}
            <span class="old-worktrees-what">
                ${details.filter(Boolean).join(" ")}
            </span>
        </span>
        <span class="trust-actions">
            ${
                moduleSheetReady(MODULE, SHEET) &&
                html`<button
                    class="button small"
                    onClick=${() => {
                        openModuleSheet(MODULE, SHEET, { scanNow: true });

                        if (!asked) {
                            void close();
                        }
                    }}
                >
                    Show list
                </button>`
            }
            <button class="button small" onClick=${() => openSheet({ type: "worktree" })}>
                Setting
            </button>
            ${
                asked &&
                html`<button class="button small primary" disabled=${starting} onClick=${start}>
                    OK
                </button>`
            }
            <button class="icon-button" aria-label="Close" title="Close" onClick=${close}>
                <${Icon} name="close" size=${13} />
            </button>
        </span>
    </div>`;
}
