// What this device keeps of widgets outside `personStorage`: the still copies of their pages (`widget-picture.js`,
// IndexedDB), and what a person typed and nothing saved yet (this tab's session storage). They hold a person's own
// data, so they end with their sign-in: `store.js` clears them wherever it clears `personStorage`. No imports, as
// `store.js` is under everything.

const NAME = "pocket-widget-pictures";
const OPEN_MS = 1000;
const DRAFTS = "pocket.widget-drafts.";

let opening;

function database() {
    opening ??= new Promise((resolve, reject) => {
        const request = indexedDB.open(NAME, 1);

        setTimeout(() => reject(new Error("The widget pictures did not open")), OPEN_MS);
        request.onupgradeneeded = () => request.result.createObjectStore("pictures");
        request.onerror = () => reject(request.error);

        request.onsuccess = () => {
            request.result.onversionchange = () => {
                request.result.close();
                opening = undefined;
            };

            resolve(request.result);
        };
    }).catch((error) => {
        opening = undefined;

        throw error;
    });

    return opening;
}

/** Run `action` on the kept copies, and wait until it is stored. A browser that refuses keeps nothing. */
export async function onDisk(mode, action) {
    if (typeof indexedDB === "undefined") {
        return undefined;
    }

    try {
        const transaction = (await database()).transaction("pictures", mode);
        const request = action(transaction.objectStore("pictures"));

        return await new Promise((resolve) => {
            transaction.oncomplete = () => resolve(request.result);
            transaction.onerror = () => resolve(undefined);
            transaction.onabort = () => resolve(undefined);
        });
    } catch {
        return undefined;
    }
}

/** Nothing more is kept in this tab until it loads again: a page that answers late must not bring a copy back. */
let closed = false;

export const keepsCopies = () => !closed;

/** Delete the copies and drafts of everyone but `owner`; without one, all of them. */
export async function clearWidgetCopies(owner = null) {
    closed ||= owner === null;

    try {
        for (const key of Object.keys(sessionStorage)) {
            if (key.startsWith(DRAFTS) && !(owner && key.startsWith(`${DRAFTS}${owner}.`))) {
                sessionStorage.removeItem(key);
            }
        }
    } catch {
        // Nothing was kept there.
    }

    if (owner === null) {
        await onDisk("readwrite", (pile) => pile.clear());

        return;
    }

    for (const key of (await onDisk("readonly", (pile) => pile.getAllKeys())) ?? []) {
        if (!String(key).startsWith(`${owner}:`)) {
            await onDisk("readwrite", (pile) => pile.delete(key));
        }
    }
}

export function keepDrafts(owner, id, value) {
    try {
        if (!closed && value.drafts.length + value.aside.length > 0) {
            sessionStorage.setItem(`${DRAFTS}${owner}.${id}`, JSON.stringify(value));
        } else {
            sessionStorage.removeItem(`${DRAFTS}${owner}.${id}`);
        }
    } catch {
        // No room, or not allowed: the drafts still go along with a move and a sleep.
    }
}

/** What `keepDrafts` kept, or null. */
export function keptDrafts(owner, id) {
    try {
        return JSON.parse(sessionStorage.getItem(`${DRAFTS}${owner}.${id}`));
    } catch {
        return null;
    }
}
