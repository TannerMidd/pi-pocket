// Commands to the server (`actions`), and the earlier entries of a session's transcript as it shows them.
import { store, TAB, uid } from "./store-state.js";
import { api, ApiError, changingAccount } from "./api-client.js";
import { isLoaded, loadedFrom } from "./view-merge.js";

const current = () => store.state.conversationId;

/**
 * A send's answer, which names what the send made (`key`). One that does not was not the server's, or was cut short:
 * an error with no status, as for no answer, since what came of the send is not known.
 */
const answered = (key) => (answer) => {
    if (answer?.[key] === undefined) {
        throw new ApiError(undefined, "The answer could not be read. Send it again: it goes once.");
    }

    return answer;
};

export const actions = {
    /** `inlineFiles`: the files the message mentions with @ go along with it. */
    submit: (text, attachments, mode, inlineFiles = false, requestId = uid()) =>
        api(`c/${current()}/submit`, {
            text,
            attachments,
            mode,
            requestId,
            tab: TAB,
            // `checks`: this tab answers `extension_check` (`live-apply.js`).
            ...(store.state.me?.role === "owner"
                ? { connection: store.state.streamId, checks: true }
                : {}),
            ...(inlineFiles ? { inlineFiles } : {}),
        }).then(answered("submissionId")),
    /** Run a command in the session's folder (`!`); `context: false` keeps it from Pi (`!!`). */
    shell: (command, context, requestId = uid()) =>
        api(`c/${current()}/shell`, { command, context, requestId }).then(answered("taskId")),
    stopShell: (taskId) => api(`c/${current()}/shell/${taskId}/stop`, {}),
    /** Run an extension's command; sending the same request id again finds the first run. */
    extensionCommand: (commandId, args, requestId = uid()) =>
        api(`c/${current()}/extension-commands`, { commandId, args, requestId }).then(
            answered("taskId"),
        ),
    /** A file or folder for the viewer. */
    view: (path) => api(`c/${current()}/view?path=${encodeURIComponent(path)}`),
    /** The file a path in a message means: as `view`, or the files that may be it, or the nearest folder. */
    findFile: (path) => api(`c/${current()}/view?find=1&path=${encodeURIComponent(path)}`),
    /** What changed in the session's folder: git's uncommitted changes, and Pi's edits. */
    changes: (id = current()) => api(`c/${id}/changes`),
    branches: () => api(`c/${current()}/branches`),
    switchBranch: (target) => api(`c/${current()}/branch`, target),
    /** Undo the uncommitted changes to one file. */
    revert: (path) => api(`c/${current()}/changes/revert`, { path }),
    abort: () => api(`c/${current()}/abort`, {}),
    /** Send the request of a run that waits for its provider's limit now, not at its time. */
    retryLimit: (id = current()) => api(`c/${id}/limit/retry`, {}),
    /** Sending the same request id again finds the first message instead of posting a second. */
    chat: (text, quote, requestId = uid()) =>
        api(`c/${current()}/chat`, {
            text,
            requestId,
            ...(quote ? { quote: { entryId: quote.entryId } } : {}),
        }),
    react: (entryId, emoji) => api(`c/${current()}/react`, { entryId, emoji }),
    pin: (target) => api(`c/${current()}/pin`, target),
    saveNotes: (text, rev) => api(`c/${current()}/notes`, { text, rev }),
    turns: (action, to) => api(`c/${current()}/turns`, { action, ...(to ? { to } : {}) }),
    setAccess: (userId, patch) => api(`users/${encodeURIComponent(userId)}`, patch),
    withdraw: (submissionId) => api(`c/${current()}/withdraw`, { submissionId }),
    /** Move one's own queued message to "steer" or "followUp", or send it now with "interrupt". */
    move: async (submissionId, mode) => {
        const id = current();
        const before = store.state.view.inbox.find((item) => item.id === submissionId);
        const result = await api(`c/${id}/move`, { submissionId, mode });

        if (result?.ok !== true) {
            throw new ApiError(undefined, "The server did not confirm the move. Check the queue.");
        }

        // A mode change is saved before the reply. Show it without waiting for the view, but do not replace a card
        // the view has since updated or removed. An Interrupt is a task that has yet to send, not a mode change.
        const { view } = store.state;

        if (
            mode !== "interrupt" &&
            before !== undefined &&
            before.mode !== mode &&
            !changingAccount &&
            current() === id &&
            view.conversation?.id === id &&
            view.inbox.includes(before)
        ) {
            const inbox = view.inbox.map((item) => (item === before ? { ...item, mode } : item));

            store.set({ view: { ...view, inbox } });
        }

        return result;
    },
    editQueued: (submissionId, id = current()) => api(`c/${id}/edit-queued`, { submissionId }),
    /** What a Stop held: send them all, or drop one or take it back into the box, by its key. */
    sendHeld: () => api(`c/${current()}/held`, { action: "send" }),
    dropHeld: (key) => api(`c/${current()}/held`, { action: "drop", key }),
    editHeld: (key, id = current()) => api(`c/${id}/held`, { action: "edit", key }),
    configure: (change) => api(`c/${current()}/configure`, change),
    /** The owner's model and thinking level for new sessions, `{ provider, modelId, thinkingLevel }`; null clears it. */
    setDefaultModel: (choice) => api("settings", { defaultModel: choice }),
    setWorktreesEnabled: (worktreesEnabled) => api("settings", { worktreesEnabled }),
    setWorktreeCleanupOnComplete: (worktreeCleanupOnComplete) =>
        api("settings", { worktreeCleanupOnComplete }),
    setWorktreeCleanupDelayHours: (worktreeCleanupDelayHours) =>
        api("settings", { worktreeCleanupDelayHours }),
    compact: (instructions) => api(`c/${current()}/compact`, { instructions }),
    reset: (note) => api(`c/${current()}/reset`, { note }),
    setInstructions: (text) => api(`c/${current()}/instructions`, { text }),
    /** A new session with this one's history through `entryId`. */
    fork: (entryId, { worktree = false } = {}) =>
        api(`c/${current()}/fork`, { entryId, ...(worktree ? { worktree } : {}) }),
    forkSession: (id) => api(`c/${id}/fork`, {}),
    /** Send a message to Pi again in a fork that ends just before it: `{ text }` edits it, `{ model }` picks another model. */
    resend: (entryId, change = {}) => api(`c/${current()}/resend`, { entryId, ...change }),
    setPlan: (on) => api(`c/${current()}/plan`, { on }),
    approvePlan: (id, revision) => api(`c/${id}/plan`, { approve: true, ...revision }),
    prompts: () => api(`c/${current()}/prompts`),
    trust: () => api(`c/${current()}/trust`),
    /** `trust`, `trust-parent`, or `distrust`, as Pi's `/trust` offers them. */
    setTrust: (choice) => api(`c/${current()}/trust`, { choice }),
    /** Pi's sessions from the terminal on this machine; one of them to look at; and one continued as a new session. */
    piSessions: (query = "") =>
        api(query === "" ? "pi-sessions" : `pi-sessions?q=${encodeURIComponent(query)}`),
    piSession: (path) => api(`pi-sessions/preview?path=${encodeURIComponent(path)}`),
    continuePiSession: (path) => api("pi-sessions/continue", { path }),
    /** `when` says when, then what Pi gets: `in 2h check the deploy`. Clock times are this device's. */
    schedule: (when) =>
        api(`c/${current()}/schedules`, {
            when,
            zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
    /** From the Schedules sheet's editor: `{ text, next?, every? }`, when as data. Clock times are this device's. */
    addSchedule: (schedule) =>
        api(`c/${current()}/schedules`, {
            ...schedule,
            zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
    /** The editor's change: it keeps the schedule's time zone unless it gives `zone`, for a new time of day. */
    updateSchedule: (id, schedule) =>
        api(`c/${current()}/schedules/${encodeURIComponent(id)}`, schedule, { method: "PUT" }),
    cancelSchedule: (id) => api(`c/${current()}/schedules/${encodeURIComponent(id)}/cancel`, {}),
    pauseSchedule: (id, paused) =>
        api(`c/${current()}/schedules/${encodeURIComponent(id)}/pause`, { paused }),
    setGoal: (command) => api(`c/${current()}/goal`, { command }),
    removeWorktree: (force) => api(`c/${current()}/worktree`, { remove: true, force }),
    clearGoal: () => api(`c/${current()}/goal`, { clear: true }),
    /** Watch the session's pull request: its branch's, or `pr` (a number or address). */
    watchPr: (pr) => api(`c/${current()}/watch`, pr ? { pr } : {}),
    unwatchPr: () => api(`c/${current()}/watch`, { stop: true }),
    /** Allow or deny a call; an ask (`host.ask`) is allowed with what was typed in its fields. */
    approve: (id, allow, values, { customization = false, group } = {}) =>
        api(`approvals/${encodeURIComponent(id)}`, {
            source: "app",
            allow,
            ...(values ? { values } : {}),
            ...(allow && customization
                ? { customization: true, connection: store.state.streamId, group }
                : {}),
        }),
    /** `worktree`: the session works in a git worktree of its own, made from the folder; `cancelStart(start)` stops it. */
    createSession: (cwd, { worktree = false, start } = {}) =>
        api("sessions", { cwd, ...(worktree ? { worktree, start } : {}) }),
    cancelStart: (start) => api("sessions/cancel", { start }),
    updateSession: (id, patch) => api(`sessions/${id}`, patch),
    upload: (file) => api(`c/${current()}/upload?name=${encodeURIComponent(file.name)}`, file),
    fullEntry: (entryId) => api(`c/${current()}/entry/${entryId}`),
    /** Show a path in the server machine's file manager: the owner's only. */
    reveal: (path) => api(`c/${current()}/reveal`, { path }),
    history: (before) => api(`c/${current()}/history?before=${before}`),
    historyAround: (around, until) =>
        api(
            `c/${current()}/history?around=${around}${until === undefined ? "" : `&until=${until}`}`,
        ),
    context: (before, query) => api(`c/${current()}/context?before=${before}&${query}`),
};

/** One request for earlier entries at a time, per conversation: its promise, which later callers share. */
let loading = null;

/**
 * Load entries of the active context before the ones this tab has: `rows` rows more (with their turn), back to the entry
 * `from`, or all of them with neither. Resolves once they are in the view; a view of another conversation by then, or a
 * new order without them (a compaction), takes nothing.
 */
export function loadEarlier({ rows, from } = {}) {
    const { view } = store.state;
    const conversationId = view.conversation?.id;
    const start = loadedFrom(view);

    if (conversationId === undefined || start === 0) {
        return Promise.resolve();
    }

    if (from !== undefined && isLoaded(view, from)) {
        return Promise.resolve();
    }

    if (loading?.conversationId === conversationId) {
        // One under way may not reach far enough: then this one asks again for the rest.
        return loading.promise.then(() => loadEarlier({ rows, from }));
    }

    const before = view.order[start];
    const query = from !== undefined ? `from=${from}` : rows !== undefined ? `rows=${rows}` : "";
    const promise = actions
        .context(before, query)
        .then((earlier) =>
            store.set((state) => {
                if (
                    state.view.conversation?.id !== conversationId ||
                    !state.view.order.includes(before)
                ) {
                    return {};
                }

                const keep = new Set(state.view.order);
                const entries = new Map();

                for (const entry of earlier) {
                    if (keep.has(entry.id)) {
                        entries.set(entry.id, entry);
                    }
                }

                // What the tab has wins, except a light one (`partial`): the one loaded is whole.
                for (const [id, entry] of state.view.entries) {
                    if (!entry.partial || !entries.has(id)) {
                        entries.set(id, entry);
                    }
                }

                return { view: { ...state.view, entries } };
            }),
        )
        .finally(() => {
            if (loading?.promise === promise) {
                loading = null;
            }
        });

    loading = { conversationId, promise };

    return promise;
}

/** The kinds of entries that show as transcript rows. */
const ROW_KINDS = new Set([
    "user",
    "assistant",
    "compaction",
    "reset",
    "shell",
    "command",
    "note",
    "turnNote",
    "widgetSend",
    "fromPi",
]);

/** Entries that show as transcript rows. Tool results show inside their call's card instead. */
export const isRow = (entry) => ROW_KINDS.has(entry.kind);

/**
 * Show the transcript from this entry down when it is above the rows shown now, as for a jump to a pinned or quoted
 * message. Compares places in the transcript, not ids: after a compaction, the summary comes first with the newest id.
 */
export function revealEntry(entryId) {
    const { view, transcriptFrom } = store.state;

    if (transcriptFrom === null) {
        return;
    }

    const ids = view.order.filter((id) => {
        const entry = view.entries.get(id);

        return entry !== undefined && isRow(entry);
    });
    const at = ids.indexOf(entryId);
    const from = ids.indexOf(transcriptFrom);

    if (at !== -1 && (from === -1 || at < from)) {
        store.set({ transcriptFrom: entryId });
    }
}
