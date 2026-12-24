// One quiet line for the owner while the disk is almost full: which workers hold the most, and a button for the finished
// ones. The server decides when it shows (`worker-space.ts`); closed, it stays away until the disk had room again.
import { useEffect, useState } from "preact/hooks";
import { api } from "./api-client.js";
import { moduleSheetReady, openModuleSheet } from "./extension-ui.js";
import { attempt, notify } from "./notices.js";
import { store } from "./store.js";
import { formatBytes, html, Icon } from "./ui.js";

const ROUTE = "disk-space";
const LOOK_MS = 5 * 60 * 1000;
/** A clean-up takes a while: then the line tells what is free now. */
const AFTER_MS = 20_000;

export function DiskSpaceBar() {
    const ready = store.state.me?.role === "owner";
    const [notice, setNotice] = useState(null);
    const [cleaning, setCleaning] = useState(false);

    useEffect(() => {
        if (!ready) {
            setNotice(null);

            return;
        }

        let gone = false;

        const look = async () => {
            if (document.hidden) {
                return;
            }

            const answer = await api(ROUTE).catch(() => undefined);

            if (!gone && answer !== undefined) {
                setNotice(answer.notice ?? null);
                setCleaning(false);
            }
        };

        const timer = setInterval(look, cleaning ? AFTER_MS : LOOK_MS);

        document.addEventListener("visibilitychange", look);

        if (!cleaning) {
            void look();
        }

        return () => {
            gone = true;
            clearInterval(timer);
            document.removeEventListener("visibilitychange", look);
        };
    }, [ready, cleaning]);

    if (!ready || !notice) {
        return null;
    }

    const { free, largest, finished } = notice;

    const clean = () =>
        attempt(async () => {
            setCleaning(true);
            await api(`${ROUTE}/clean`, {});
            notify("info", "Finished workers are being cleaned up. One that is in use stays.");
        });

    const close = () =>
        attempt(async () => {
            await api(`${ROUTE}/closed`, {});
            setNotice(null);
        });

    return html`<div class="trust-bar old-worktrees-bar disk-space-bar" role="status">
        <span class="grow">
            ${`The disk is almost full: ${formatBytes(free)} free.${
                largest.length === 0
                    ? ""
                    : ` Largest workers: ${largest
                          .map((worker) => `${worker.title} (${formatBytes(worker.bytes)})`)
                          .join(", ")}.`
            }`}
        </span>
        <span class="trust-actions">
            ${
                finished.count > 0 &&
                html`<button
                    class="button small"
                    disabled=${cleaning}
                    title="Removes the folders of finished workers. Chats, and work that is not merged, stay."
                    onClick=${clean}
                >
                    ${cleaning ? "Cleaning up…" : `Clean up now (${formatBytes(finished.bytes)})`}
                </button>`
            }
            ${
                moduleSheetReady("session-cleanup", "cleanup") &&
                html`<button
                    class="button small"
                    onClick=${() => openModuleSheet("session-cleanup", "cleanup", { scanNow: true })}
                >
                    Show list
                </button>`
            }
            <button class="icon-button" aria-label="Close" title="Close" onClick=${close}>
                <${Icon} name="close" size=${13} />
            </button>
        </span>
    </div>`;
}
