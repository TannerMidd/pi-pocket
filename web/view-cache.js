// The views of sessions this tab left, kept in memory and on the device (`session-cache.js`), to show again at once, and
// how the server's view of the session shown is applied over them.
import {
    clearWorkspaceReadCaches,
    emptyView,
    isWorkspaceUri,
    store,
    transport,
} from "./store-state.js";
import { goesOn, loadedFrom, mergeView } from "./view-merge.js";
import { fingerprint } from "./text-hash.js";
import * as disk from "./session-cache.js";

/**
 * What the sessions this tab keeps in its memory may take in all, as the length of their JSON: once parsed they take
 * about 1.6 times that (measured on real sessions), so about 25 MB. However many sessions that is: 26 real ones took
 * 7.5 MB. The device keeps more (`DEVICE_CHARS`): a session that went from memory loads from there in a moment.
 */
const KEPT_CHARS = 16_000_000;
/**
 * What the sessions this browser keeps on the device (`session-cache.js`, IndexedDB) may take in all, as the length of
 * their JSON: about 100 MB. Shared by every tab of the browser; the sessions used longest ago go first.
 */
const DEVICE_CHARS = 100_000_000;

/**
 * The views of sessions this tab left, by conversation id, least recently shown first: `{ view, size, place, seen }`,
 * with `size` as `keptSize` measures it (undefined until the next `trimKept`), `place` where the reader was
 * (`transcriptPlace`), and `seen` the session as the list showed it then (`seenOf`).
 */
export const keptViews = new Map();
/** Each entry's JSON length, measured once: an entry does not change (a new one replaces it). */
const entrySizes = new WeakMap();
let trimming;
/** Sessions kept in memory since the last `settleKept`, to save on the device too. */
const unsaved = new Set();
/** The session whose view the server sent since the tab showed it: what the tab keeps of it then is up to date. */
let synced = null;
/** What the list showed of the session the tab shows, when the tab kept its view (`seen`): still so until it is synced. */
let shownSeen = null;

/**
 * Whether a view can be kept: one the code that runs on the server now sent whole. A light entry (`partial`) would have
 * to come again, and one another build of the server sent may differ from what this one sends (`build`).
 */
function keepable(view) {
    return (
        view.conversation != null &&
        view.build != null &&
        view.build === store.state.server?.build &&
        loadedFrom(view) < view.order.length &&
        ![...view.entries.values()].some((entry) => entry.partial)
    );
}

/** Strip per-client remote capability, write generation, branch, and peer worker state before keeping or restoring a cached view. */
function scrubRemoteReadState(view) {
    const isRemote = isWorkspaceUri(view.agent?.cwd) || isWorkspaceUri(view.conversation?.cwd);
    const needsPeerScrub = !Array.isArray(view.peerWorkers) || view.peerWorkers.length > 0;

    if (!isRemote && !needsPeerScrub) {
        return view;
    }

    return {
        ...view,
        ...(isRemote ? { workspaceRead: null, workspaceWrite: null, branch: null } : {}),
        ...(needsPeerScrub ? { peerWorkers: [] } : {}),
    };
}

/**
 * A view as it is kept: its newest entries (one whose earlier messages were all loaded, as Find does, keeps the ones it
 * opens with), where the reader was in it, as far up as its rows are kept, and the session as the list shows it.
 */
function keptRecord(view) {
    const id = view.conversation.id;
    const { transcriptFrom, transcriptPlace } = store.state;
    const kept = scrubRemoteReadState(newestOf(view));

    return {
        view: kept,
        size: undefined,
        place:
            transcriptPlace === null ||
            (transcriptFrom !== null && !kept.entries.has(transcriptFrom))
                ? null
                : { ...transcriptPlace, from: transcriptFrom },
        // As the list shows it now, if the view is up to date; else as it was when the tab kept what it shows.
        seen: synced === id ? seenOf(id) : shownSeen,
    };
}

/** Whether the session `id` shows with a view the server sent since: not one this tab kept, which may be old. */
export const viewSynced = (id) => synced === id && store.state.view.conversation?.id === id;

/** Keep the view of the session this tab leaves, to show it again at once (`keptView`), here and on the device. */
export function keepView(view) {
    const id = view.conversation?.id;

    if (id === undefined) {
        return;
    }

    keptViews.delete(id);

    if (!keepable(view)) {
        return;
    }

    keptViews.set(id, keptRecord(view));
    unsaved.add(id);
    // Measured and saved after the switch has drawn: not in the tap's time. A switch does not put off one already
    // planned, so quick switches one after another still trim what is kept.
    trimming ??= setTimeout(() => {
        trimming = undefined;
        settleKept();
    }, 500);
}

function settleKept() {
    // Saved first: what goes from memory may stay on the device, which has more room.
    for (const id of unsaved) {
        const kept = keptViews.get(id);

        if (kept !== undefined) {
            void saveToDevice(kept);
        }
    }

    unsaved.clear();
    trimKept();
}

/** Drop the views kept longest without a visit until what is kept fits in `KEPT_CHARS`. */
function trimKept() {
    let total = 0;

    for (const kept of keptViews.values()) {
        kept.size ??= keptSize(kept.view);
        total += kept.size;
    }

    for (const [oldest, kept] of keptViews) {
        if (total <= KEPT_CHARS) {
            break;
        }

        keptViews.delete(oldest);
        total -= kept.size;
    }
}

/** What a kept view takes, as JSON: its entries, its order's ids, and the rest of the view (authors grows with it). */
function keptSize(view) {
    const { entries, order, ...rest } = view;
    let size = order.length * 8 + JSON.stringify(rest).length;

    for (const entry of entries.values()) {
        let each = entrySizes.get(entry);

        if (each === undefined) {
            each = JSON.stringify(entry).length;
            entrySizes.set(entry, each);
        }

        size += each;
    }

    return size;
}

/** Entries a view keeps when it is left: at most this many of the newest, which is still more than it opens with. */
const KEPT_PER_SESSION = 1500;

/** The view with only its newest entries (`KEPT_PER_SESSION`), or as it is when it has no more. */
function newestOf(view) {
    if (view.entries.size <= KEPT_PER_SESSION) {
        return view;
    }

    const entries = new Map();

    for (const id of view.order.slice(-KEPT_PER_SESSION)) {
        const entry = view.entries.get(id);

        if (entry !== undefined) {
            entries.set(id, entry);
        }
    }

    return { ...view, entries };
}

/**
 * Forget every view this tab kept, here and on the device, and keep the one it shows from being kept or named (`build`
 * null, as for a view mixed from two builds): this person's access changed (a role, the sessions shared with them),
 * another person signed in, the server runs other code, or a session left the list. Until the server answers again, a
 * kept view could show what they may no longer see.
 */
export function forgetKept() {
    keptViews.clear();
    unsaved.clear();
    lastSaved = null;
    // A read ahead from the device that is under way keeps nothing it read before this.
    warmedFor = null;
    clearWorkspaceReadCaches();
    void disk.clear().catch(() => {});

    const { view } = store.state;

    if (view.build != null) {
        store.set({ view: { ...view, build: null } });
    }
}

// ─── Sessions kept on the device ───────────────────────────────────────────────────────────────────────────────────

/**
 * Who is signed in, and this server's build, as the page carries them (`serveApp`): `{ user, build }`, the same shape
 * `hello` sends, so a session the device kept can be checked (`usable`) before `/api/me` answers. Null when the page
 * names neither, as for a signed-out request.
 */
export function knownFromPage() {
    const text = document.getElementById("pocket-known")?.textContent;

    if (!text) {
        return null;
    }

    try {
        const known = JSON.parse(text);

        return known?.user?.id && typeof known.build === "string" ? known : null;
    } catch {
        return null;
    }
}

/**
 * Whether this browser keeps sessions on the device: the server allows it (`PI_POCKET_SESSION_CACHE`), and it can.
 * Before `/api/me` answers, the page saying who is signed in (`knownFromPage`) says the server allows it: a server
 * that does not sends no such page, and what it kept is checked again once the answer comes.
 */
export const onDevice = () =>
    !deviceCacheStopped &&
    (store.state.server?.deviceCache === true ||
        (store.state.me === undefined && store.state.server == null && knownFromPage() !== null)) &&
    typeof indexedDB !== "undefined";

/** Set at sign-out, in this tab or another: the device keeps nothing more. */
let deviceCacheStopped = false;

/** The device keeps nothing more: this person signs out, here or in another tab. */
export function stopDeviceCache() {
    deviceCacheStopped = true;
}

/**
 * Whose sessions these are, and what they may see: a person's id, role, and shared sessions. What the device kept for
 * another, or before this person's rights changed, is not shown.
 */
const ownerOf = (me) => fingerprint(JSON.stringify([me.id, me.role, me.sessions ?? null]));

/** The view the device last saved for the session shown, and where the reader was then: not saved again unchanged. */
let lastSaved = null;

/** Save a kept session on the device: `kept` as `keptRecord` makes it. A failure keeps nothing there, which is fine. */
async function saveToDevice(kept) {
    const me = store.state.me;

    if (!onDevice() || !me) {
        return;
    }

    kept.size ??= keptSize(kept.view);

    try {
        await disk.save(
            kept.view.conversation.id,
            { view: kept.view, place: kept.place, seen: kept.seen },
            { owner: ownerOf(me), build: kept.view.build, size: kept.size },
            DEVICE_CHARS,
        );
    } catch {
        // Storage full, refused, or closed: the next save tries again.
    }
}

/**
 * Save the session shown, once it settles: a reload, or a tab the system closed in the background, then opens it at once.
 * Only a whole view the server's build sent, and only when it or where the reader is changed since the last save.
 */
export function saveShown() {
    const { view, transcriptPlace, conversationId } = store.state;

    if (
        !onDevice() ||
        view.conversation?.id !== conversationId ||
        !keepable(view) ||
        (lastSaved?.view === view && lastSaved.place === transcriptPlace)
    ) {
        return;
    }

    lastSaved = { view, place: transcriptPlace };
    void saveToDevice(keptRecord(view));
}

let savingShown;
let savedFor = null;

// A few seconds after the shown session last changed, and as the page goes to the background, where a phone may close it.
store.subscribe((state) => {
    if (state.view !== savedFor) {
        savedFor = state.view;
        clearTimeout(savingShown);
        savingShown = setTimeout(
            () =>
                typeof requestIdleCallback === "function"
                    ? requestIdleCallback(saveShown, { timeout: 2000 })
                    : saveShown(),
            3000,
        );
    }
});

/**
 * A session the device kept, as `keptView` gives one from memory, if it is this person's, from a server of this build,
 * and the session still shown: undefined otherwise. Only what the person may see now: one no longer shared with them is
 * not in their list, and the server says it is missing.
 */
export async function deviceView(id) {
    return onDevice() && store.state.me ? adopt(id, await readDevice(id)) : undefined;
}

/** What the device kept of a session, unchecked (`adopt` checks it): undefined if nothing, or it cannot be read. */
export function readDevice(id) {
    return typeof indexedDB === "undefined"
        ? Promise.resolve(undefined)
        : disk.read(id).catch(() => undefined);
}

/**
 * Whether what the device kept of session `id` may be used: this person's, with the same rights, of this build. Before
 * `/api/me` answers, the page's own word of who and which build (`knownFromPage`) stands in for the store's.
 */
export function usable(found, id, { me, server } = store.state) {
    return (
        found !== undefined &&
        onDevice() &&
        me != null &&
        found.info.owner === ownerOf(me) &&
        found.info.build === server?.build &&
        found.record.view?.build === server.build &&
        found.record.view.conversation?.id === id
    );
}

/** A session the device kept (`readDevice`), as `deviceView` gives it, once it is checked. */
export function adopt(id, found, identity = store.state) {
    if (
        !usable(found, id, identity) ||
        store.state.conversationId !== id ||
        store.state.view.conversation != null
    ) {
        return undefined;
    }

    keptViews.set(id, {
        ...found.record,
        view: scrubRemoteReadState(found.record.view),
        size: found.info.size,
    });

    return keptView(id);
}

/** Whose and which build's sessions `warmFromDevice` last read ahead, so it does so once for each. */
let warmedFor = null;

/**
 * Read ahead into memory the sessions the device kept that were used last, as many as memory keeps (`KEPT_CHARS`), one
 * at a time while the page is idle: after a reload, going to one of them shows it at once, as before the reload.
 */
export async function warmFromDevice() {
    const { me, server } = store.state;

    if (!onDevice() || !me || !server?.build) {
        return;
    }

    const key = `${server.build}:${ownerOf(me)}`;

    if (warmedFor === key) {
        return;
    }

    warmedFor = key;

    let infos;

    try {
        infos = await disk.list();
    } catch {
        return;
    }

    // The ones used last that fit, then read oldest first: memory drops the one first in its order first.
    const chosen = [];
    let total = 0;

    for (const kept of keptViews.values()) {
        total += kept.size ?? 0;
    }

    // Only sessions the list has: one it no longer has is not this person's to see.
    const listed = new Set(store.state.sessions.map((session) => session.id));

    for (const info of infos
        .filter((each) => listed.has(each.id))
        .sort((a, b) => b.usedAt - a.usedAt)) {
        if (total + info.size > KEPT_CHARS) {
            break;
        }

        chosen.push(info);
        total += info.size;
    }

    const read = [];

    for (const info of chosen.reverse()) {
        await new Promise((resolve) =>
            typeof requestIdleCallback === "function"
                ? requestIdleCallback(resolve, { timeout: 1000 })
                : setTimeout(resolve, 50),
        );

        if (warmedFor !== key) {
            return;
        }

        let found;

        try {
            found = await disk.read(info.id, false);
        } catch {
            return;
        }

        if (usable(found, info.id)) {
            read.push([
                info.id,
                {
                    ...found.record,
                    view: scrubRemoteReadState(found.record.view),
                    size: found.info.size,
                },
            ]);
        }
    }

    // Forgotten meanwhile (`forgetKept`: a session no longer shared, another person): what was read stays out.
    if (warmedFor !== key || read.length === 0) {
        return;
    }

    // Before what the tab kept itself meanwhile, which is newer; never the one it shows.
    const own = [...keptViews];

    keptViews.clear();

    for (const [id, kept] of read) {
        if (id !== store.state.conversationId) {
            keptViews.set(id, kept);
        }
    }

    for (const [id, kept] of own) {
        keptViews.delete(id);
        keptViews.set(id, kept);
    }

    trimKept();
}

/** Drop what the device kept of one session (the server says it is missing, or it did not go on from what it had). */
export function dropFromDevice(id) {
    if (typeof indexedDB !== "undefined") {
        void disk.drop((info) => info.id === id).catch(() => {});
    }
}

/** Drop what the device kept that this server cannot use: another person's, older rights, or another build's. */
export function tidyDevice(me, server) {
    if (typeof indexedDB === "undefined") {
        return;
    }

    if (server?.deviceCache !== true || !me) {
        void disk.clear().catch(() => {});

        return;
    }

    const owner = ownerOf(me);

    void disk.drop((info) => info.owner !== owner || info.build !== server.build).catch(() => {});
}

/**
 * The session as the list shows it, as far as what its transcript shows goes: when it last moved up (a message, Pi
 * starting work), when its last run ended, and whether Pi works there now. Null when it is not in the list.
 */
function seenOf(id) {
    const session = store.state.sessions.find((each) => each.id === id);

    return session === undefined
        ? null
        : {
              updatedAt: session.updatedAt,
              endedAt: session.endedAt ?? null,
              busy: session.busy === true,
          };
}

/**
 * Whether a kept session waits behind the loading screen until the server's view of it comes: with Appearance's Wait
 * for updates, when the list says it changed since the tab left it (or Pi works there), and only on a connection that
 * is open, which brings that view soon. Otherwise the kept view shows at once, and what came since slides in.
 */
function holdsFor(kept) {
    if (kept?.seen == null || store.state.appearance?.waitForUpdates !== true) {
        return false;
    }

    const now = seenOf(kept.view.conversation.id);

    return (
        store.state.connection === "open" &&
        (now === null ||
            now.busy ||
            kept.seen.busy ||
            now.updatedAt !== kept.seen.updatedAt ||
            now.endedAt !== kept.seen.endedAt)
    );
}

/**
 * What the store shows for a session the tab goes to: the view it kept, taken out (it is kept again when the tab leaves),
 * and where the reader was in it; or an empty view. One held for its changes (`holdsFor`) opens at the bottom once they
 * come, as a session does that was not kept.
 */
export function keptView(id) {
    const kept = keptViews.get(id);

    keptViews.delete(id);
    synced = null;
    shownSeen = kept?.seen ?? null;

    if (kept === undefined) {
        // Not in memory: the device may have it (`showKept` reads it). Until that read, or the server's view, the
        // transcript shows the loading screen in the session's pane.
        return {
            view: emptyView(),
            transcriptFrom: null,
            transcriptPlace: null,
            holding: null,
        };
    }

    const hold = holdsFor(kept);
    const place = hold ? null : kept.place;

    return {
        view: kept.view,
        transcriptFrom: place?.from ?? null,
        transcriptPlace: place === null ? null : { keep: place.keep },
        holding: hold ? id : null,
    };
}

/**
 * What this tab has of the session it shows, for the server (`have` in `/api/events`): the order's ids up to the last
 * one it has, as a fingerprint, and from where on it has their entries. The server checks it (`Room.push`), and then
 * leaves those out of the view it sends. Null with nothing to name.
 */
export function haveOf(view) {
    // A light entry (`partial`) is not had: the server sends it whole after it, and would not if it were named.
    if (
        view.conversation?.id !== store.state.conversationId ||
        view.build == null ||
        [...view.entries.values()].some((entry) => entry.partial)
    ) {
        return null;
    }

    const from = loadedFrom(view);
    const count = view.order.length;

    return from >= count
        ? null
        : `${from}.${count}.${fingerprint(view.order.join(","))}.${view.build}`;
}

export function applyView(data) {
    // One of a session this tab has left, sent before the server heard of the switch (`show`): not the one it shows.
    if (data.conversation.id !== store.state.conversationId) {
        return;
    }

    // A view that goes on from what this tab kept must go on from what it has. If it does not, which should not happen,
    // the session opens again from the start.
    if (data.orderFrom !== undefined && !goesOn(store.state.view, data)) {
        keptViews.delete(data.conversation.id);
        dropFromDevice(data.conversation.id);
        store.set({ view: emptyView() });
        transport.connect();

        return;
    }

    if (data.full) {
        synced = data.conversation.id;
    }

    let clearId = null;

    // A session held for its changes (`holdsFor`) shows with them.
    store.set((state) => {
        const prev = state.view;
        const next = mergeView(prev, data);
        const prevCwd = prev.agent?.cwd ?? prev.conversation?.cwd ?? "";
        const nextCwd = next.agent?.cwd ?? next.conversation?.cwd ?? "";
        const nextRemote =
            isWorkspaceUri(next.agent?.cwd) || isWorkspaceUri(next.conversation?.cwd);
        const canFiles = nextRemote
            ? Boolean(next.workspaceRead?.files)
            : state.me?.role !== "viewer";
        const canBranch = nextRemote
            ? Boolean(next.workspaceRead?.branches)
            : state.me?.role !== "viewer";

        const prevGen = prev.workspaceWrite?.generation ?? null;
        const nextGen = next.workspaceWrite?.generation ?? null;
        const prevBranch = JSON.stringify(prev.branch ?? null);
        const nextBranch = JSON.stringify(next.branch ?? null);

        if (
            prev.conversation?.id !== next.conversation?.id ||
            prevCwd !== nextCwd ||
            Boolean(prev.workspaceRead) !== Boolean(next.workspaceRead) ||
            prevGen !== nextGen ||
            JSON.stringify(prev.workspaceWrite ?? null) !==
                JSON.stringify(next.workspaceWrite ?? null) ||
            (nextRemote && prevBranch !== nextBranch)
        ) {
            clearId = next.conversation?.id ?? data.conversation.id;
        }

        const closeFileSheet = state.sheet?.type === "file" && !canFiles;
        const closeBranchSheet = state.sheet?.type === "branch" && !canBranch;

        return {
            view: next,
            missing: null,
            holding: null,
            ...(canFiles ? {} : { filesOpen: false, filesTarget: null }),
            ...(closeFileSheet || closeBranchSheet ? { sheet: null } : {}),
        };
    });

    if (clearId !== null) {
        clearWorkspaceReadCaches(clearId);
    }
}

/**
 * PiP's conversation, for its panel (`pip.js`): the same view, from a view of its own beside the session's. It names
 * nothing kept, so only an update goes on from its order; one that does not fit opens the panel's view again.
 */
export function applyPipView(data) {
    // A new connection opens the panel's view again (`pip.js`), with all of its order.
    if (data.orderFrom !== undefined && !goesOn(store.state.pipView, data)) {
        store.set({ pipView: emptyView() });
        transport.connect();

        return;
    }

    store.set((state) => ({ pipView: mergeView(state.pipView, data) }));
}
