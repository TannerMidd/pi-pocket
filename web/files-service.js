// What the app gives a module that shows a session's files. `pocket.use("core:files")`: reads and actions through the
// app's own routes, which check the person each time. Before and after each one, the tab must still show that session to
// the same person: an answer for another one goes nowhere. `pocket.use("core:diff")`: how the app draws a diff.
import { api, changingAccount } from "./api-client.js";
import { DiffFile, diffPrefs, forgetFileTexts, keptFileText, setDiffPrefs } from "./diff.js";
import { fingerprint, parseDiff } from "./diff-parse.js";
import { fileBytes } from "./file-bytes.js";
import { loadFiles, suggestFiles } from "./files.js";
import { layoutFor } from "./panel-state.js";
import { personStorage } from "./person-storage.js";
import { provideCore } from "./points.js";
import { RunFrame } from "./run-frame.js";
import { fileSession } from "./session-service.js";
import { branchAvailable } from "./sheets/branch.js";
import { openSheet, store } from "./store.js";
import { downloadUrl, fileUrl, html } from "./ui.js";

/** Who asks: a person whose rights changed meanwhile is another one here. */
const asker = () => `${store.state.me?.id}:${store.state.me?.role}`;

/** Throws once the tab no longer shows session `id` to `who`: an AbortError, which nobody needs to hear of. */
function check(id, who) {
    if (changingAccount || id === null || id !== store.state.conversationId || who !== asker()) {
        throw Object.assign(new Error("This file is no longer available."), { name: "AbortError" });
    }
}

async function bound(id, run) {
    const who = asker();

    check(id, who);
    const answer = await run();

    check(id, who);

    return answer;
}

const query = (path) => `path=${encodeURIComponent(path)}`;

async function readDiff(id, path) {
    const response = await fetch(`/api/c/${id}/changes/diff?${query(path)}`);
    const text = await response.text();

    if (!response.ok) {
        let failure;

        try {
            failure = JSON.parse(text).error;
        } catch {
            // Not the server's answer (a proxy's page, say): the status says enough.
        }

        throw new Error(failure ?? `HTTP ${response.status}`);
    }

    return text;
}

/** Only a view that asks for live changes pays for idle checks. One clock and one request for the focused tab. */
const IDLE_MS = 30_000;
const QUIET_MS = 1200;
const BUSY_MS = 4000;
const MAX_LISTENERS = 64;
let feed;

function watchChanges(id, who) {
    const listeners = new Set();
    const events = new AbortController();
    const options = { signal: events.signal };
    let last;
    let timer;
    let due = Infinity;
    let request;
    let observed;
    let again = Infinity;

    function pause() {
        clearTimeout(timer);
        due = Infinity;
        request?.controller.abort();
        request = undefined;
        observed = null;
        again = Infinity;
    }

    // Move a check forward, never postpone it indefinitely while entries arrive.
    function schedule(wait) {
        const at = performance.now() + wait;

        if (request) {
            again = Math.min(again, wait);
        } else if (at < due) {
            due = at;
            clearTimeout(timer);
            timer = setTimeout(checkList, wait);
        }
    }

    function current() {
        return !document.hidden && document.hasFocus() && fileSession(id);
    }

    function retire() {
        for (const listener of listeners) {
            listener.stop();
        }
    }

    function follow() {
        if (
            id !== store.state.conversationId ||
            who !== asker() ||
            changingAccount ||
            store.state.missing
        ) {
            retire();

            return;
        }

        const now = current();

        if (!now) {
            pause();
        } else if (!observed || now.cwd !== observed.cwd) {
            pause();
            schedule(0);
        } else if (
            now.latest !== observed.latest ||
            now.busy !== observed.busy ||
            now.branch !== observed.branch
        ) {
            // As in the Files panel, coalesce a stream of new entries rather than running Git on each one.
            schedule(now.busy ? BUSY_MS : QUIET_MS);
        }

        observed = now;
    }

    async function checkList() {
        due = Infinity;

        if (!current() || events.signal.aborted || who !== asker()) {
            pause();

            return;
        }

        const controller = new AbortController();
        const { signal } = controller;
        const started = performance.now();
        const data = bound(id, () => api(`c/${id}/changes`, undefined, { signal })).then(
            JSON.stringify,
        );
        let token;
        let error;

        request = { controller, data };

        try {
            token = await data;
        } catch (failure) {
            error = failure;
            token = `error:${failure.status}`;
        }

        if (signal.aborted) {
            return;
        }

        if (!current() || who !== asker()) {
            pause();

            return;
        }

        // Send no paths. Keep the answer available through read() until the last listener returns.
        for (const listener of [...listeners]) {
            if (signal.aborted || !listeners.has(listener) || (!listener.first && token === last)) {
                continue;
            }

            listener.first = false;

            try {
                const run = listener.run;

                run();
            } catch (failure) {
                console.error("A change listener failed", failure);
            }
        }

        if ([401, 403, 404].includes(error?.status)) {
            retire();
        } else if (!signal.aborted) {
            last = token;
            request = undefined;
            schedule(Math.min(again, Math.max(IDLE_MS, 10 * (performance.now() - started))));
            again = Infinity;
        }
    }

    const unsubscribe = store.subscribe(follow);

    document.addEventListener("visibilitychange", follow, options);
    window.addEventListener("focus", follow, options);
    window.addEventListener("blur", pause, options);
    window.addEventListener("pagehide", pause, options);
    window.addEventListener("pageshow", follow, options);

    return {
        id,
        who,
        retire,
        // Share a simultaneous Files refresh (for example, both views returning to the tab). Each gets its own copy.
        read() {
            if (!request && current() && who === asker()) {
                follow();
                clearTimeout(timer);
                void checkList();
            }

            return request?.data.then(JSON.parse);
        },
        listen(run, lifetime) {
            if (listeners.size >= MAX_LISTENERS) {
                throw new Error("Too many listeners for Changes. Share one across the view.");
            }

            const listener = {
                run,
                first: true,
                stop() {
                    lifetime?.removeEventListener("abort", listener.stop);

                    if (listeners.delete(listener) && !listeners.size) {
                        unsubscribe();
                        events.abort();
                        pause();
                        feed = undefined;
                    }
                },
            };

            listeners.add(listener);
            lifetime?.addEventListener("abort", listener.stop, { once: true });
            follow();

            if (observed && !request) {
                schedule(0);
            }

            return listener.stop;
        },
    };
}

function onChanges(id, run, lifetime) {
    const who = asker();

    if (
        lifetime?.aborted ||
        !Number.isSafeInteger(id) ||
        id < 1 ||
        id !== store.state.conversationId ||
        !store.state.me ||
        typeof run !== "function"
    ) {
        return () => {};
    }

    if (feed && (feed.id !== id || feed.who !== who)) {
        feed.retire();
    }

    feed ??= watchChanges(id, who);

    return feed.listen(run, lifetime);
}

function changes(id) {
    return bound(id, () => {
        const shared = feed?.id === id && feed.who === asker() && feed.read();

        return shared || api(`c/${id}/changes`);
    });
}

export const filesService = Object.freeze({
    /** A file or a folder. */
    view: (id, path) => bound(id, () => api(`c/${id}/view?${query(path)}`)),
    /** The file that a path in a message means: as `view`, or the files it may be, or the nearest folder. */
    find: (id, path) => bound(id, () => api(`c/${id}/view?find=1&${query(path)}`)),
    /** What changed in the folder: git's uncommitted changes, and Pi's edits. */
    changes,
    onChanges: (id, run) => onChanges(id, run),
    /** One changed file's diff, as git writes it. */
    diff: (id, path) => bound(id, () => readDiff(id, path)),
    /** Undo the uncommitted changes to one file. */
    revert: (id, path) => bound(id, () => api(`c/${id}/changes/revert`, { path })),
    /** Show a path in the file manager of the machine that the server runs on: the owner's. */
    reveal: (id, path) => bound(id, () => api(`c/${id}/reveal`, { path })),
    /** The whole of a file, up to the limit of file viewers. `size`: the bytes it should have, when known. */
    bytes: (id, path, { size, signal }) =>
        bound(id, () => fileBytes(downloadUrl(path, id), size, signal)),
    /** The address of an image, or with `download` of any file to save. */
    url: (id, path, { download = false } = {}) => (download ? downloadUrl : fileUrl)(path, id),
    /** Get the list that `suggest` searches, unless a recent one is here; with `ifMissing`, unless any is. */
    list: ({ ifMissing = false } = {}) => loadFiles({ ifMissing }),
    /** Files and folders for what was typed, as the message box's @ list finds them. */
    suggest: (text) => suggestFiles(text),
    /** Hear when a list for `suggest` arrives. Returns how to stop. */
    onList(run) {
        let known = store.state.filesLoaded;

        return store.subscribe(({ filesLoaded }) => {
            if (filesLoaded !== known) {
                known = filesLoaded;
                run();
            }
        });
    },
    /** Opens the app's branch picker at the element `from` (a selector). */
    switchBranch(from) {
        if (branchAvailable()) {
            openSheet({ type: "branch", from });
        }
    },
    /** Whether the keys are free for the panel: no sheet or launcher over it, and no question that opens. */
    keysFree: () =>
        !store.state.sheet &&
        !store.state.launcher &&
        (store.state.openingAsk ?? null)?.approval.conversationId !== store.state.conversationId,
    /** The panel's tab that the app itself kept for a session, before 1.0.0. */
    olderTab: (id) => layoutFor(id).filesTab,
    /** The files that this person marked as viewed in a session's changes, `{ [path]: fingerprint }`, on this device. */
    viewed(id) {
        try {
            return JSON.parse(personStorage.get(`viewed.${id}`)) ?? {};
        } catch {
            return {};
        }
    },
    setViewed: (id, marks) => void personStorage.set(`viewed.${id}`, JSON.stringify(marks)),
    /** An HTML file with its scripts on, in the sandbox that artifacts have. */
    RunPage: ({ source, title }) =>
        html`<${RunFrame} source=${source} title=${title} from=${`the file “${title}”`} />`,
});

export const diffService = Object.freeze({
    /** The files in a diff's text, and a fingerprint that tells one text from another. */
    parse: parseDiff,
    fingerprint,
    /** One file's diff, with its header. */
    File: DiffFile,
    /** How diffs show on this device: `{ layout: "auto" | "unified" | "split", wrap }`. */
    prefs: () => diffPrefs,
    setPrefs: setDiffPrefs,
    /** Whether the lines that a file's diff leaves out are here to show at once, and how to forget a session's. */
    kept: keptFileText,
    forget: forgetFileTexts,
});

const byLifetime = new WeakMap();

provideCore("files", filesService, (lifetime) => {
    if (!byLifetime.has(lifetime)) {
        byLifetime.set(
            lifetime,
            Object.freeze({
                ...filesService,
                onChanges: (id, run) => onChanges(id, run, lifetime),
            }),
        );
    }

    return byLifetime.get(lifetime);
});
provideCore("diff", diffService);
