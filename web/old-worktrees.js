// The first start of 0.37.0 releases the old workers that a lead accepted or archived before, or that finished before.
// This bar tells the owner what goes and when, until they answer, close it, or the time ends. The time of those that only
// finished starts once this bar is on the screen. The server keeps all of it.
import { useEffect, useRef, useState } from "preact/hooks";
import { api } from "./api-client.js";
import { moduleSheetReady, openModuleSheet } from "./extension-ui.js";
import { attempt } from "./notices.js";
import { store } from "./store.js";
import { plural } from "./turns.js";
import { html, Icon, shortBytes } from "./ui.js";

const MODULE = "session-cleanup";
const SHEET = "workers";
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

function isOnScreen(element) {
    if (!element || document.hidden) {
        return false;
    }

    const { left, top, width, height } = element.getBoundingClientRect();

    return element.contains(document.elementFromPoint(left + width / 2, top + height / 2));
}

export function OldWorktreesBar() {
    // The clean-up runs with the module off too: then only its list is missing.
    const ready = store.state.me?.role === "owner";
    const [notice, setNotice] = useState(null);
    const [turn, setTurn] = useState(0);
    const bar = useRef(null);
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

    // Not at once: only a bar that a person can look at counts, and not one under a sheet.
    useEffect(() => {
        if (!ready || !notice?.unseen) {
            return;
        }

        let sent = false;
        const timer = setInterval(async () => {
            if (sent || !isOnScreen(bar.current)) {
                return;
            }

            sent = true;
            const { workers } = notice;
            const answer = await api(`${ROUTE}/seen`, { workers }).catch(() => undefined);

            sent = answer !== undefined;

            if (sent) {
                setNotice((now) => (now === notice ? (answer.notice ?? null) : now));
            }
        }, 1000);

        return () => clearInterval(timer);
    }, [ready, notice]);

    if (!ready || !notice) {
        return null;
    }

    const answer = (what) =>
        attempt(async () => {
            await api(`${ROUTE}/${what}`, { workers: notice.workers });
            setNotice(null);
        });
    const close = () => answer("closed");

    const { goes, stays, branches, bytes, at } = notice;

    return html`<div class="trust-bar old-worktrees-bar" role="status" ref=${bar}>
        <span class="grow">
            ${`${[
                ...(goes === 0
                    ? []
                    : [`${plural(goes, "finished worker")} (${shortBytes(bytes)})`]),
                ...(branches === 0
                    ? []
                    : [`the merged branches of ${plural(branches, "old worker")}`]),
            ].join(" and ")} will be removed at ${clock(at)}.${
                stays === 0 ? "" : ` ${stays} ${stays === 1 ? "stays" : "stay"}.`
            }`}
            <span class="old-worktrees-what">
                Their folders go for good, with ignored files and .env files. Chats and unmerged work stay.
            </span>
        </span>
        <span class="trust-actions">
            ${
                moduleSheetReady(MODULE, SHEET) &&
                html`<button
                    class="button small"
                    onClick=${() => {
                        openModuleSheet(MODULE, SHEET);
                    }}
                >
                    Show list
                </button>`
            }
            ${
                goes > 0 &&
                html`<button class="button small" onClick=${() => answer("now")}>
                        Clean up now
                    </button>
                    <button class="button small" onClick=${() => answer("keep")}>Keep</button>`
            }
            <button class="icon-button" aria-label="Close" title="Close" onClick=${close}>
                <${Icon} name="close" size=${13} />
            </button>
        </span>
    </div>`;
}
