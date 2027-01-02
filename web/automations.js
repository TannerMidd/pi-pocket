// Read current features separately from the work they left. The sheets and their actions still use the app's
// authenticated routes. No browser service can look up another session, list a person's hooks, or read a log.
import { featureOn } from "./store-state.js";
import { Confirm } from "./model-confirm.js";
import {
    actions,
    canSteer,
    notify,
    openSheet,
    serverClockOffset,
    store,
    worktreeReleasedOf,
} from "./store.js";
import {
    countdown,
    focusLost,
    formatClock,
    formatWhen,
    repeatText,
    Sheet,
    useSecond,
} from "./ui.js";

const session = () => store.state.view.conversation?.kind === "session";

export const backgroundCount = () => {
    const { sessions, conversationId } = store.state;

    return sessions.find((item) => item.id === conversationId)?.background ?? 0;
};

export const backgroundOn = () => featureOn("background");
export const backgroundAvailable = () =>
    backgroundOn() ||
    backgroundCount() > 0 ||
    store.state.server?.choices?.off?.includes("background.ts") === true;
export const schedulesOn = () => featureOn("schedules");
export const schedulesAvailable = () =>
    session() && (schedulesOn() || store.state.view.schedules?.length > 0);
export const triggersOn = () => featureOn("triggers");
export const watchAvailable = () =>
    session() &&
    !store.state.view.conversation?.pip &&
    !worktreeReleasedOf(store.state.conversationId) &&
    featureOn("pr-watch");

/** A person may steer but not have the turn. The server checks both again when it receives a command. */
export const driving = () => {
    const { me, view } = store.state;

    return Boolean(me && canSteer() && (!view.turns?.on || view.turns.driver === me.id));
};

/** Bind each sheet's requests to the opening, the person and the session. This also rejects late responses. */
export function onSheet(sheet) {
    const { me, conversationId } = store.state;
    const person = me?.id;
    const role = me?.role;

    return () =>
        person != null &&
        store.state.me?.id === person &&
        store.state.me.role === role &&
        store.state.sheet === sheet &&
        !store.state.missing &&
        store.state.conversationId === conversationId;
}

/** The facts for commands and entry points only. Read these again on use, not just when the control appeared. */
function get() {
    const { me, conversationId, view } = store.state;
    const here = conversationId != null && view.conversation?.id === conversationId;
    const schedules = here && schedulesAvailable() ? (view.schedules ?? []) : null;

    return Object.freeze({
        conversationId,
        background: here && session() && backgroundAvailable(),
        /** Also in a subagent's conversation, which can have commands of its own to list. */
        commands: here && backgroundAvailable(),
        schedules: schedules !== null,
        count: schedules?.length ?? 0,
        paused: schedules?.filter((each) => each.paused !== undefined).length ?? 0,
        schedule: here && session() && schedulesOn(),
        webhooks: Boolean(me && canSteer() && triggersOn()),
        watch: here && watchAvailable() && driving(),
        driving: driving(),
        watching: view.watch?.status === "watching",
        steer: Boolean(me && canSteer()),
    });
}

function open(id, which) {
    const current = get();

    if (
        current.conversationId === id &&
        ["background", "schedules", "webhooks"].includes(which) &&
        current[which === "background" ? "commands" : which]
    ) {
        openSheet({ type: which === "webhooks" ? "hooks" : which });
    }
}

function check(id, name) {
    const now = get();

    if (now.conversationId !== id || !now[name] || !driving()) {
        throw new Error("You cannot run this command in this session now.");
    }
}

async function schedule(id, when) {
    check(id, "schedule");

    if (typeof when !== "string") {
        throw new Error("Give a time and message.");
    }

    const person = store.state.me.id;

    try {
        const added = await actions.schedule(when);

        if (store.state.me?.id === person && store.state.conversationId === id) {
            notify("info", `Scheduled for ${formatWhen(added.next)}.`);
        }
    } catch {
        throw new Error("Could not schedule this message. Check its time and try again.");
    }
}

async function watch(id, pr) {
    check(id, "watch");

    if (pr !== undefined && typeof pr !== "string") {
        throw new Error("Give a PR number or URL.");
    }

    const person = store.state.me.id;

    try {
        const { number } = await actions.watchPr(pr);

        if (store.state.me?.id === person && store.state.conversationId === id) {
            notify(
                "info",
                `Watching PR #${number}: Pi hears when its checks fail, it has conflicts, or reviewers comment, until it is merged.`,
            );
        }
    } catch {
        throw new Error("Could not watch this pull request.");
    }
}

export const automationService = Object.freeze({
    get,
    open,
    schedule,
    watch,
    ui: Object.freeze({
        Sheet,
        Confirm,
        countdown,
        focusLost,
        formatClock,
        formatWhen,
        repeatText,
        useSecond,
        serverClockOffset,
    }),
});
