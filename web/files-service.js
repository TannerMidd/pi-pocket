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

export const filesService = Object.freeze({
    /** A file or a folder. */
    view: (id, path) => bound(id, () => api(`c/${id}/view?${query(path)}`)),
    /** The file that a path in a message means: as `view`, or the files it may be, or the nearest folder. */
    find: (id, path) => bound(id, () => api(`c/${id}/view?find=1&${query(path)}`)),
    /** What changed in the folder: git's uncommitted changes, and Pi's edits. */
    changes: (id) => bound(id, () => api(`c/${id}/changes`)),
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
    /** The panel's tab that the app itself kept for a session, before 0.38.0. */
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

provideCore("files", filesService);
provideCore("diff", diffService);
